"""Bounded replay batches with an independent durable receipt per report."""
import json
from contextlib import nullcontext
import re
from hashlib import sha256
from typing import Any
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from ...core.repeat_log import RepeatedFailureLog
from ...daemon_registry.records import CommandEventMismatchError, DeletedDaemonNodeError, LateOutputLeaseMismatchError, UnknownDaemonNodeError
from ...daemon_registry.runs.reports import ReportPredecessorMissing
from ...persistence.daemon.reports import ReportReceiptConflict, matches_report_receipt
from ..actors import bearer_token
from ..bodies import json_body
from ..deps import AppContextDep
from .daemon_events import daemon_node_event

router = APIRouter()
# A failed group is retried from the daemon's outbox until it lands.
_group_failures = RepeatedFailureLog()
_REPORT_TYPES = frozenset({
    'run.output', 'run.output.batch', 'run.collaboration', 'run.completed', 'run.failed', 'run.cancelled',
})


def _validate_report_identity(report: Any) -> None:
    if (
        not isinstance(report, dict)
        or not isinstance(report.get('body'), str)
        or not isinstance(report.get('id'), str)
        or not re.fullmatch(r'[0-9a-f]{64}', report['id'])
        or report.get('digest') != sha256(report['body'].encode()).hexdigest()
    ):
        raise HTTPException(400, 'Invalid report identity or payload digest.')


def _record_report_metrics(request: Request, value: Any) -> None:
    if not isinstance(value, dict) or value.get('type') not in _REPORT_TYPES:
        raise HTTPException(400, 'Invalid report payload.')
    if value['type'] == 'run.completed':
        state = request.state
        state.run_completed_count = getattr(state, 'run_completed_count', 0) + 1
        files = value.get('generatedFiles')
        state.artifact_count = getattr(state, 'artifact_count', 0) + (len(files) if isinstance(files, list) else 0)
        state.run_id = value.get('runId')


def _authorize(registry: Any, sandbox_id: str, token: str | None) -> None:
    try:
        registry.assert_node_event_authorized(sandbox_id, token)
    except DeletedDaemonNodeError as error:
        raise HTTPException(410, 'Computer retired.') from error
    except PermissionError as error:
        raise HTTPException(401, 'Invalid Computer credential.') from error
    except UnknownDaemonNodeError as error:
        raise HTTPException(404, 'Computer not found.') from error


def _accept_batch(
    registry: Any, sandbox_id: str, token: str | None, reports: list[dict[str, str]], *,
    release_tokens: bool = False,
    request: Request | None = None,
    releases: set[tuple[str, str, str]] | None = None,
) -> list[dict[str, Any]]:
    _authorize(registry, sandbox_id, token)
    receipts: list[dict[str, Any]] = []
    groups: dict[tuple[str, str], list[tuple[dict[str, str], dict[str, Any]]]] = {}
    parsed = []
    for report in reports:
        try:
            if request is not None:
                _validate_report_identity(report)
            # The HTTP handler owns this parsed envelope. Free its raw report
            # text as we decode it, before waiting on the receipt transaction.
            value = json.loads(report.pop('body') if request is not None else report['body'])
            if request is not None:
                _record_report_metrics(request, value)
        except (ValueError, TypeError, KeyError, RecursionError) as error:
            if request is not None:
                raise HTTPException(400, 'Invalid report payload.') from error
            receipts.append({'id': report['id'], 'digest': report['digest'], 'status': 400,
                             'detail': str(error)[:200] if isinstance(error, ValueError) else 'Invalid daemon report payload.'})
            continue
        try:
            event = daemon_node_event(value)
        except (ValueError, TypeError, KeyError) as error:
            parse_detail = str(error)[:200] if isinstance(error, ValueError) else 'Invalid daemon report payload.'
            receipts.append({'id': report['id'], 'digest': report['digest'], 'status': 400, 'detail': parse_detail})
            continue
        finally:
            del value
        parsed.append((report, event))
    # Validate the complete envelope before letting it release any receipts.
    if releases:
        registry.daemon_store.release_report_receipts(sandbox_id, releases)
    if not parsed:
        return receipts
    existing = registry.daemon_store.report_receipt_rows({(event['commandId'], report['id']) for report, event in parsed})
    for report, event in parsed:
        # Retries may outlive command and thread history; acknowledge from
        # their bound receipts before acquiring a live thread mutation scope.
        try:
            accepted = matches_report_receipt(existing.get((event['commandId'], report['id'])), sandbox_id, report['digest'])
        except ReportReceiptConflict as error:
            receipts.append({'id': report['id'], 'digest': report['digest'], 'status': 409, 'detail': str(error)})
            continue
        if accepted:
            registry.settle_acknowledged_stop(sandbox_id, event)
            receipts.append({'id': report['id'], 'digest': report['digest'], 'status': 200})
            continue
        streamed = event['type'] in {'run.output', 'run.output.batch', 'run.collaboration'}
        key = (event['sessionId'], event['commandId'] if streamed else report['id'])
        groups.setdefault(key, []).append((report, event))
    for (session_id, identity), group in groups.items():
        streamed = group[0][1]['type'] in {'run.output', 'run.output.batch', 'run.collaboration'}
        group_receipts: list[dict[str, Any]] = []
        try:
            scope = registry.report_stream_scope(
                sandbox_id, token, session_id, identity, {report['id'] for report, _ in group},
            ) if streamed else nullcontext()
            with scope as stream:
                for report, event in group:
                    status = 200
                    detail: str | None = None
                    try:
                        registry.handle_durable_report(sandbox_id, event, token, report['id'], report['digest'], stream)
                    except (ReportPredecessorMissing, LateOutputLeaseMismatchError) as error:
                        status = 503
                        detail = str(error)
                    except CommandEventMismatchError as error:
                        status = 409
                        detail = str(error)
                    # Validation ended before this transaction. Unexpected
                    # processing errors must roll it back and stay retryable,
                    # just as they do on the single-event endpoint.
                    group_receipts.append({'id': report['id'], 'digest': report['digest'], 'status': status,
                                           **({'detail': detail[:200]} if detail else {})})
        except CommandEventMismatchError as error:
            group_receipts = [{'id': report['id'], 'digest': report['digest'], 'status': 409,
                               'detail': str(error)} for report, _event in group]
        except Exception as error:  # noqa: BLE001 - a failed transaction rolls back this stream; unrelated report groups must still progress
            first = group[0][1]
            _group_failures.failure(
                'Durable report group failed',
                (sandbox_id, first.get('runId'), first['type'], type(error).__name__),
                error,
                node_id=sandbox_id, session_id=session_id, run_id=first.get('runId'),
                command_id=first.get('commandId'), event_type=first['type'],
            )
            group_receipts = [{'id': report['id'], 'digest': report['digest'], 'status': 500,
                               'detail': 'Report processing failed; retry later.'} for report, _event in group]
        receipts.extend(group_receipts)
    if release_tokens:
        accepted_ids = {(receipt['id'], receipt['digest']) for receipt in receipts if receipt['status'] == 200}
        tokens = registry.daemon_store.report_release_tokens(sandbox_id, {
            (event['commandId'], report['id'], report['digest']) for report, event in parsed
            if (report['id'], report['digest']) in accepted_ids
        })
        for receipt in receipts:
            if receipt['status'] == 200 and (generation := tokens.get((receipt['id'], receipt['digest']))):
                receipt['releaseToken'] = generation
    return receipts


def _receipt_releases(values: Any) -> set[tuple[str, str, str]]:
    if not isinstance(values, list) or len(values) > 50:
        raise HTTPException(400, 'Expected at most 50 receipt releases.')
    releases = set()
    for value in values:
        try:
            if not isinstance(value, dict):
                raise ValueError('Invalid receipt release.')
            command, identity, generation = (value.get(key) for key in ('commandId', 'id', 'token'))
            if (not isinstance(command, str) or not isinstance(identity, str) or not isinstance(generation, str)
                    or not re.fullmatch(r'[0-9a-f]{64}', identity)):
                raise ValueError('Invalid receipt release.')
            releases.add((str(UUID(command)), identity, str(UUID(generation))))
        except ValueError as error:
            raise HTTPException(400, 'Invalid receipt release.') from error
    return releases


@router.post('/daemon-nodes/{sandbox_id}/reports')
async def daemon_reports(sandbox_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    token = bearer_token(request)
    await run_in_threadpool(_authorize, ctx.registry, sandbox_id, token)
    body = await json_body(request, report_upload=True)
    reports = body.get('reports', [])
    releases = _receipt_releases(body.get('releases', []))
    if not isinstance(reports, list) or len(reports) > 50 or not (reports or releases):
        raise HTTPException(400, 'Expected 1 to 50 reports or receipt releases.')
    receipts = await run_in_threadpool(
        _accept_batch, ctx.registry, sandbox_id, token, reports,
        release_tokens=request.headers.get('X-Relay-Receipt-Release') == '1',
        request=request, releases=releases,
    )
    return {'receipts': receipts, **({'released': True} if releases else {})}
