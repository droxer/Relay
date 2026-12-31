"""One Task owns the definition until the owner explicitly saves a copy."""
import asyncio

from relay.persistence.task.reducer import materialize_task_events
from task_setup import mark_task_ready
from test_standalone_workflows import standalone_world
from test_team_workflows import workflow_world


def test_temporary_project_workflow(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, _, _, project, payload):
        step = {**payload['workflowSteps'][0], 'requiresApproval': True}
        step.pop('expectedOutputs')
        body = {'projectId': project['id'], 'title': 'Inspect', 'temporaryWorkflowSteps': [step]}
        for conflict in ({'assignedAgentId': step['agentId']}, {'temporaryWorkflowSteps': []},
                         {'temporaryWorkflowSteps': [{**step, 'agentId': 'missing'}]},
                         {'temporaryWorkflow': {'id': 'forged'}}):
            assert client.post('/api/v1/tasks', json=body | conflict).status_code in (400, 409)
        response = client.post('/api/v1/tasks', json=body)
        assert response.status_code == 201, response.text
        task = response.json()
        definition = task['temporaryWorkflow']
        assert definition['id'] == task['assignedWorkflowId']
        assert materialize_task_events(task['events'])['temporaryWorkflow'] == definition
        record = client.get(f"/api/v1/tasks/{task['id']}?view=record").json()
        assert record['temporaryWorkflow'] == definition
        for suffix in ("", "&scope=home"):
            summary, = client.get("/api/v1/tasks?view=summary" + suffix).json()["tasks"]
            assert summary["temporaryAgentIds"] == [step["agentId"]]
            assert "temporaryWorkflow" not in summary
        assert client.patch(f"/api/v1/tasks/{task['id']}", json={
            "title": "Mutate", "temporaryWorkflowSteps": [step],
        }).status_code == 400
        assert not app.state.team_store.workflow_store.list_workflows(project['ownerUserId'])
        assert client.post('/api/v1/tasks', json={
            'title': 'Reuse', 'projectId': project['id'], 'assignedWorkflowId': definition['id'],
        }).status_code == 409
        started = client.post(f"/api/v1/tasks/{task['id']}/runs", json={})
        assert started.status_code == 202, started.text
        run = started.json()['session']['workflowRuns'][0]
        assert run['status'] == 'awaiting_approval'
        assert run['workflowSnapshot']['workflowSteps'] == definition['workflowSteps']


def test_temporary_standalone_scheduler_and_reassignment(monkeypatch):
    with standalone_world(monkeypatch) as (app, client, _, _, agent, body):
        request = {'computerId': body['computerId'], 'title': 'Inspect',
                   'temporaryWorkflowSteps': body['workflowSteps']}
        task = client.post('/api/v1/tasks', json=request).json()
        changed = client.patch(f"/api/v1/tasks/{task['id']}", json={'assignedAgentId': agent['id']})
        assert changed.status_code == 200, changed.text
        assert 'temporaryWorkflow' not in changed.json()
        assert 'temporaryAgentIds' not in changed.json()
        task = client.post('/api/v1/tasks', json=request).json()
        mark_task_ready(client, task)
        asyncio.run(app.state.task_scheduler.tick())
        assert app.state.task_store.get_task(task['id'])['status'] == 'waiting_for_human'
        assert not client.get('/api/v1/workflows?scope=standalone').json()['workflows']


def test_create_start_gate_complete_and_save_copy(monkeypatch):
    from test_workflow_progression import decision, finish, take

    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        steps = [
            {'id': f'step-{i}', 'name': f'Step {i}', 'agentId': agent_id,
             'instructions': 'Check the result', 'acceptanceCriteria': [], 'requiresApproval': i == 2}
            for i, agent_id in enumerate(payload['memberAgentIds'], 1)
        ]
        response = client.post('/api/v1/tasks/runs', json={
            'title': 'Implement and check', 'projectId': project['id'], 'temporaryWorkflowSteps': steps,
            'assignedAgentId': None, 'assignedTeamId': None, 'assignedWorkflowId': None,
        })
        assert response.status_code == 202, response.text
        task = response.json()['task']
        sid = response.json()['session']['id']
        registry = app.state.registry
        first, = take(registry, node)
        assert first['logicalAgentId'] == steps[0]['agentId']
        finish(registry, node, first, {})
        assert not take(registry, node)
        session = app.state.session_store.get_session(sid)
        assert session['workflowRuns'][0]['status'] == 'awaiting_approval'
        approved = client.post(f'/api/v1/threads/{sid}/workflow-decisions', json=decision(session, 'approve'))
        assert approved.status_code == 200, approved.text
        last, = take(registry, node)
        assert last['logicalAgentId'] == steps[1]['agentId']
        finish(registry, node, last, {})
        run = client.get(f"/api/v1/tasks/{task['id']}/workflow-history").json()['threads'][0]['workflowRuns'][0]
        assert run['status'] == 'completed'
        snapshot = run['workflowSnapshot']
        assert snapshot['id'].startswith('temporary:')
        result = client.post('/api/v1/workflows', json={
            'projectId': snapshot['projectId'], 'name': 'Reusable', 'workflowSteps': snapshot['workflowSteps'],
        })
        assert result.status_code == 201, result.text
        assert result.json()['workflow']['id'] != task['assignedWorkflowId']
        assert result.json()['workflow']['workflowSteps'] == steps


def test_temporary_dispatch_rechecks_project_membership(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        step = {'id': 'one', 'name': 'Build', 'instructions': 'Build', 'agentId': payload['leadAgentId']}
        response = client.post('/api/v1/tasks', json={
            'title': 'Build', 'projectId': project['id'], 'temporaryWorkflowSteps': [step],
        })
        assert response.status_code == 201, response.text
        app.state.project_store.update_project(project['id'], {'members': []}, expected_version=project['version'])
        started = client.post(f"/api/v1/tasks/{response.json()['id']}/runs", json={})
        assert 'team_workflow_project_not_member' in started.text
        assert not app.state.registry.take_commands(node['id'], 'token_node_here')
