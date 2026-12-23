import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AGENT_NAMES, getAgent, initialAgentState, agentTaskPrompt, type AgentName, type AgentState} from '../src/index.js';

function withPermissionAdapter(agent: AgentName, state: AgentState): AgentState {
  const prompts = getAgent(agent).permissionPrompts;
  return prompts.kind === 'adapter' ? {
    ...state,
    permission_prompt: {adapter: prompts.adapter, command: process.execPath, args: ['adapter.js'], env: {}},
  } : state;
}

test('all runtime commands receive the same live project bot tool contract', () => {
  const state={...initialAgentState('What should we do next?'), project_manager:{isBot:true,projectId:'p',agentId:'a',bindingRevision:1,toolCommand:'node ".relay/manager-test/tool.cjs"'}};
  const prompt=agentTaskPrompt(state);
  assert.match(prompt,/Read fresh project data before answering or acting on requests that depend on the Project's current state/);
  assert.match(prompt,/Never assign yourself a Task/);
  assert.match(prompt,/Participate in discussions/);
  assert.match(prompt,/break down a goal.*relay_propose_task_changes.*acceptance criteria.*unassigned.*owner confirmation/);
  assert.match(prompt,/owner reviews and applies/);
  assert.match(prompt,/taskId,fields/);
  assert.match(prompt,/relay_create_workflow.*projectId.*workflowSteps/);
  assert.match(prompt,/relay_start_task.*taskId.*saved assignment/);
  assert.match(prompt,/relay_stop_task.*taskId.*stop_requested/);
  for(const kind of AGENT_NAMES) {
    const command=getAgent(kind).buildCommand(withPermissionAdapter(kind,state));
    assert.match(command,/Relay project bot/);
    assert.match(command,/manager-test\/tool.cjs/);
  }
});

test('every runtime receives daemon-owned managed MCP context outside the prompt',async()=>{
  const {runAgentNode}=await import('../src/index.js');
  const context=JSON.stringify({disabled:true});
  for(const agent of AGENT_NAMES){
    let invoked=false;
    await runAgentNode(agent,withPermissionAdapter(agent,initialAgentState('A normal run')),{runtimeEnv:{RELAY_MCP_RUN_CONTEXT:context},execStream:async(command,args,options)=>{
      invoked=true;assert.equal(options?.env?.RELAY_MCP_RUN_CONTEXT,context);
      assert.ok(!command.includes(context));
      return {exit_code:0,stdout:'',stderr:''};
    }});
    assert.equal(invoked,true);
  }
});

test('a Project Agent gets scoped reads and Task creation and editing instructions', () => {
  const state={...initialAgentState('Build the page'), relay_mcp:{toolCommand:'node ".relay/manager-test/tool.cjs"'}, project_reader:{projectId:'p',agentId:'b',bindingRevision:1,toolCommand:'node ".relay/manager-test/tool.cjs"'}};
  const prompt=agentTaskPrompt(state);
  assert.match(prompt,/Relay project records/);
  assert.match(prompt,/relay_list_tasks/);
  assert.match(prompt,/relay_create_task/);
  assert.match(prompt,/Tasks you created/);
  assert.doesNotMatch(prompt,/relay_propose_task_changes|relay_create_workflow|relay_create_automation|relay_(?:start|stop)_task|Relay project bot/);
});

test('a Project run without a role scope receives no work tool instructions', () => {
  const state = {
    ...initialAgentState('Draft the project setup'),
    workspace_scope: { computerId: 'computer', projectId: 'project' },
    relay_mcp: { toolCommand: 'node ".relay/manager-test/tool.cjs"' },
  };
  assert.doesNotMatch(agentTaskPrompt(state), /relay_(?:list|create)_tasks?/);
});

test('every runtime gets standalone Task and Automation tools independently of Project access', () => {
  const state = {...initialAgentState('Organize my work'), relay_mcp:{toolCommand:'node ".relay/manager-test/tool.cjs"'}};
  for (const agent of AGENT_NAMES) {
    const command = getAgent(agent).buildCommand(withPermissionAdapter(agent, state));
    assert.match(command, /relay_create_task/);
    assert.match(command, /relay_create_automation/);
    assert.match(command, /standalone work on this Computer/);
    assert.match(command, /manager-test\/tool.cjs/);
  }
});

test('every agent runtime receives the admitted workspace boundary', () => {
  for (const agent of AGENT_NAMES) {
    const state = withPermissionAdapter(agent, {...initialAgentState('Work'), workspace_scope:{computerId:'computer',projectId:'project'}});
    const command = getAgent(agent).buildCommand(state);
    assert.match(command, /This run belongs only to Project project on Computer computer/);
    assert.match(command, /Do not switch to another Thread, Task, Automation or Project directory/);
  }
});
