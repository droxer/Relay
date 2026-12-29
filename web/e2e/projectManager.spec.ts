import {expect,test} from '@playwright/test';

for (const width of [390, 1440]) {
  test(`project chat lists its private bot separately from agents at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const stamp = "2026-11-06T00:00:00Z";
    const placement = { computerId: "computer", daemonNodeId: "node", desiredState: "active", status: "ready" };
    const agent = { id: "ada", displayName: "Ada", executorKind: "codex", defaultRole: "implementer", supervisorUserId: "u", enabled: true, availability: "ready", version: 1, skills: [], placements: [{ ...placement, id: "p-ada", agentId: "ada" }], createdAt: stamp, updatedAt: stamp };
    const bot = { ...agent, id: "bot", displayName: "Atlas", placements: [{ ...placement, id: "p-bot", agentId: "bot" }] };
    const project = { id: "launch", name: "Launch", ownerUserId: "u", computerId: "computer", enabled: true, members: [{ agentId: "ada", role: "implementer", enabled: true }, { agentId: "bot", role: "planner", projectManager: true, enabled: true }], botAgentId: "bot", botAgent: bot, botName: "Atlas", version: 1, workspaceLayout: "project", workspaceSubpath: "projects/launch", createdAt: stamp, updatedAt: stamp };
    const session = { id: "project-chat", taskGoal: "Plan launch", projectId: "launch", ownerUserId: "u", participantAgentIds: ["ada", "bot"], participants: ["human"], computerId: "computer", daemonNodeId: "node", status: "completed", phase: "done", agentRuns: [], events: [], artifacts: [], decisions: [], collaborationRounds: [], createdAt: stamp, updatedAt: stamp, execution: { phase: "terminal", executionConfirmed: true, deletionRequested: false, canDelete: true, blockingReason: null, lastConfirmedAt: stamp, nextRecoveryAt: null } };
    const node = { id: "node", userId: "u", workspaceId: "host", computerId: "computer", name: "Computer", activeRuns: [], online: true, status: "ready", agents: { codex: "ready" }, capabilities: ["thread-workspaces", "project-workspaces"] };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      let json: unknown = { sessions: [session], agents: [agent], projects: [project], project, nodes: [node], teams: [], tasks: [], skills: [], sandboxes: [] };
      if (path.endsWith("/auth/me")) json = { authenticated: true, user: { id: "u", userId: "u", username: "Fei", role: "user", language: "en" } };
      if (path.endsWith("/threads/project-chat")) json = session;
      if (path.endsWith("/queue")) json = { messages: [], paused: false };
      if (path.endsWith("/events")) { await route.fulfill({ contentType: "text/event-stream", body: "" }); return; }
      await route.fulfill({ json });
    });
    await page.goto("/threads/project-chat");
    await page.getByRole("combobox", { name: "Choose the project team or an agent" }).click();
    const botGroup = page.getByRole("group", { name: "Project Bot", exact: true });
    await expect(botGroup.getByRole("option", { name: /Atlas/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /Atlas/ })).toHaveCount(1);
    const agents = page.getByRole("group", { name: "Project agents", exact: true });
    await expect(agents.getByRole("option")).toHaveCount(1);
    await expect(agents.getByRole("option", { name: /Ada/ })).toBeVisible();
    await botGroup.getByRole("option", { name: /Atlas/ }).click();
    await expect(page.getByRole("combobox", { name: "Choose the project team or an agent" })).toContainText("Atlas");
  });
}

for (const variant of [{mobile:false,zh:false},{mobile:false,zh:true},{mobile:true,zh:false},{mobile:true,zh:true}]) {
  const {mobile,zh}=variant;
  const hasWorkflow = mobile || zh;
  test(`Project Bot is an Agent role named on the dashboard (${mobile ? 'mobile' : 'desktop'} ${zh ? 'Chinese' : 'English'})`, async ({page}, testInfo) => {
    await page.setViewportSize(mobile ? {width:390,height:844} : {width:1440,height:900});
    const stamp='2026-11-06T00:00:00Z';
    const agent={id:'ada',displayName:'Ada',executorKind:'codex',defaultRole:'implementer',supervisorUserId:'u',enabled:true,availability:'ready',version:1,skills:[],placements:[{id:'placement',agentId:'ada',computerId:'computer',daemonNodeId:'node',desiredState:'active',status:'ready'}],createdAt:stamp,updatedAt:stamp};
    const project={id:'launch',name:'Autumn launch',ownerUserId:'u',computerId:'computer',enabled:true,members:[{agentId:'ada',role:'planner',projectManager:true,enabled:true,responsibilities:'Coordinate the launch'}],botAgentId:'ada',managerAgentId:'ada',managerThreadId:'manager-thread' as string|null,leadAgentId:'ada',version:1,workspaceLayout:'project',workspaceSubpath:'projects/launch',createdAt:stamp,updatedAt:stamp};
    const session={id:'manager-thread',taskGoal:'Autumn launch · Project Bot',projectId:'launch',ownerUserId:'u',participantAgentIds:['ada'],participants:['human'],status:'completed',phase:'done',events:[],agentRuns:[],artifacts:[],decisions:[],collaborationRounds:[],createdAt:stamp,updatedAt:stamp,execution:{phase:'terminal',executionConfirmed:true,deletionRequested:false,canDelete:true,blockingReason:null,lastConfirmedAt:stamp,nextRecoveryAt:null}};
    const sessions: Array<typeof session & {projectLeadDiscussion?: true}>=[session];
    let sent=0; let managerReads=0; let conversations=0;
    const agentReads:string[]=[];
    const applications: unknown[]=[];const tasks: Array<Record<string,unknown>>=[];
    const workflows=hasWorkflow?[{id:'delivery',version:2,name:'Delivery',available:true,workflowSteps:[{name:'Build',requiresApproval:true}]}]:[];
    const proposal={id:'proposal',projectId:'launch',threadId:'manager-thread',agentId:'ada',runId:'run',state:'pending',revision:1,createdAt:stamp,
      discussionRefs:[{roundId:'initial',timestamp:stamp,topic:'Check login?'}],
      operations:[{id:'0',kind:'create',key:'design',fields:{title:'Design login',description:'List accepted login states.',priority:'high'},after:[],afterTaskIds:[]},
        {id:'1',kind:'create',key:'build',fields:{title:'Build login',...(hasWorkflow?{assignedWorkflowId:'delivery'}:{})},
         workflowVersion:hasWorkflow?(zh?1:2):undefined,rationale:'Review login',after:[],afterTaskIds:[]}]};
    await page.route('**/api/**', async route => {
      const {pathname:path, searchParams}=new URL(route.request().url());const method=route.request().method();
      let body: unknown={sessions,agents:[agent],teams:[],nodes:[],projects:[project],tasks,sandboxes:[],skills:[]};
      if(path.endsWith('/queue')) body={messages:[],paused:false};
      if(path.endsWith('/auth/me')) body={authenticated:true,user:{id:'u',userId:'u',username:'Fei',role:'user',theme:zh?'dark':'light',language:zh?'zh-CN':'en'}};
      if(path.endsWith('/agents') && searchParams.get('view')==='summary') agentReads.push('roster');
      if(path.endsWith('/agents/ada') && searchParams.get('view')==='badge') {agentReads.push('badge');body={agent};}
      if(path.endsWith('/manager/conversation') && method==='POST') {
        const threadId=`discussion-${++conversations}`;
        sessions.push({...session,id:threadId,taskGoal:'',projectLeadDiscussion:true});
        body={threadId,agentId:agent.id};
      }
      if(path.endsWith('/manager')) {managerReads++;body={project,workflows,manager:{agentId:'ada',agentName:'Ada',threadId:'manager-thread',toolsAvailable:true,reason:null,candidates:[{id:'ada',displayName:'Ada'},{id:'builder',displayName:'Ben'}]},proposals:[proposal]};}
      if(path.endsWith('/manager/proposals')) body={proposals:searchParams.get('threadId')===proposal.threadId?[proposal]:[]};
      const thread=sessions.find(item=>path.endsWith(`/threads/${item.id}`));
      if(thread) body=thread;
      if(path.endsWith('/messages') && method==='POST') {sent++;body=session;}
      if(path.endsWith('/proposal/apply')) {
        const input=route.request().postDataJSON();
        applications.push(input);
        proposal.state='applied';
        proposal.revision=2;
        for(const [index, op] of proposal.operations.entries()) {
          const id=index===0?'created-task':'build-login';
          const fields=input.fields[op.id]??op.fields;
          tasks.push({...fields,id,projectId:'launch',status:'backlog',isRoutine:false,ownerUserId:'u',
            prerequisiteTaskIds:index===0?[]:['created-task'],linkedSessionIds:[],createdAt:stamp,updatedAt:stamp});
          Object.assign(op,{fields,taskId:id,atApplication:index===0?'ready':'waiting'});
        }
        body={proposal,tasks};
      }
      if(path.endsWith('/events')) {await route.fulfill({status:200,contentType:'text/event-stream',body:''});return;}
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
    });
    await page.goto('/projects/launch');
    // The dashboard names the holder from the project it already loaded: no manager fetch.
    const line=page.getByRole('group',{name:zh?'项目机器人':'Project Bot',exact:true});
    await expect(line.getByRole('link',{name:'Ada'})).toBeVisible();
    await expect(line).toContainText(zh?'软件工程师':'Software Engineer');
    await expect(page.getByRole('button',{name:zh?'对话':'Chat',exact:true})).toHaveCount(0);
    await expect(line.getByRole('button',{name:zh?'发起讨论':'Discuss',exact:true})).toBeVisible();
    await expect(line).not.toContainText(zh?'不承接本项目的任务':'Never takes tasks in this project');
    if (mobile) {
      const actions = line.locator(".project-manager-line-actions");
      await expect(actions).toHaveCSS("width", await line.evaluate(el => getComputedStyle(el).width));
      for (const button of await actions.getByRole("button").all()) {
        expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
    }
    expect(managerReads).toBe(0);
    expect(agentReads).toEqual(['badge']);
    await page.screenshot({path:testInfo.outputPath(`project-manager-line-${mobile?'mobile':'desktop'}-${zh?'zh-dark':'en'}.png`),fullPage:true});
    // A quick topic opens a new Thread with its question drafted, unsent.
    await line.getByRole('button',{name:zh?'选择讨论话题':'Start with a topic',exact:true}).click();
    await page.getByRole('menuitem',{name:zh?'下一步任务':'Next tasks',exact:true}).click();
    await expect(page).toHaveURL(/\/threads\/discussion-1/);
    expect(conversations).toBe(1);
    const question=zh?'这个项目下一步应该做什么？请说明优先顺序。':'What should we do next in this project? Explain the priorities.';
    const composer=page.getByRole('textbox',{name:zh?'给 项目机器人 发送消息':'Message Project Bot',exact:true});
    await expect(composer).toHaveValue(question);
    await page.goto('/projects/launch');
    await line.getByRole('button',{name:zh?'发起讨论':'Discuss',exact:true}).click();
    await expect(page).toHaveURL(/\/threads\/discussion-2/);
    expect(conversations).toBe(2);
    await expect(composer).toHaveValue('');
    await page.goto('/threads/discussion-1');
    await expect(composer).toHaveValue(question);
    expect(sent).toBe(0);
    // Proposals a manager run staged still show in the Thread that produced them.
    await page.goto('/threads/manager-thread');expect(sent).toBe(0);
    const title=page.getByRole('textbox',{name:zh?'目标':'Goal',exact:true}).first();
    await expect(title).toHaveValue('Design login');await page.reload();await expect(title).toHaveValue('Design login');
    await expect(page.locator(".manager-actions").first()).toHaveCSS("display", "flex");
    await title.fill('Design sign in');
    await page.getByRole('textbox',{name:zh?'描述和验收标准':'Description and acceptance criteria'}).last().fill('Reject invalid credentials');
    await page.getByRole('combobox',{name:zh?'依据的讨论':'Source discussion'}).selectOption('initial');
    const assignments=page.getByRole('combobox',{name:hasWorkflow?(zh?'执行方式':'Execution'):'Assigned agent',exact:true});
    await assignments.first().selectOption('builder');
    const assignee=assignments.last();
    await expect(assignee).toHaveValue(zh?'stale':hasWorkflow?'workflow:delivery':'');
    if(zh) await expect(page.getByRole('button',{name:'应用变更',exact:true})).toBeDisabled();
    await expect(assignee.locator('option[value="ada"]')).toHaveCount(0);
    await assignee.selectOption('builder');
    if(hasWorkflow) {
      await assignee.selectOption('');
      await assignee.selectOption('workflow:delivery');
      await expect(page.getByText(zh?'Build (人工审批)':'Build (Human approval)',{exact:true})).toBeVisible();
    }
    await page.getByRole('checkbox',{name:'Design sign in'}).last().click();
    // The proposal sits inline in the Thread: no fold or close control over it.
    const notice=page.getByRole('region',{name:zh?'建议的任务变更':'Proposed task changes'});
    await expect(notice.getByRole('button',{name:new RegExp(`^${zh?'建议的任务变更':'Proposed task changes'}`)})).toHaveCount(0);
    expect(applications).toHaveLength(0);
    await page.screenshot({path:testInfo.outputPath(`project-manager-${mobile?'mobile':'desktop'}-${zh?'zh-dark':'en'}.png`),fullPage:true});
    await page.getByRole('button',{name:zh?'应用变更':'Apply changes',exact:true}).click();
    await expect(notice.getByRole('link',{name:'Design sign in'})).toHaveAttribute('href','/projects/launch?task=created-task');
    await expect(notice.getByRole('link',{name:'Build login'})).toHaveAttribute('href','/projects/launch?task=build-login');
    await expect(notice).toContainText(zh?'已应用变更':'Changes applied');
    await expect(title).toBeHidden();
    expect(applications).toMatchObject([{operationIds:['0','1'],discussionRoundId:'initial',
      ...(hasWorkflow?{workflowReviews:{'1':{id:'delivery',version:2}}}:{}),
      fields:{'0':{assignedAgentId:'builder'},'1':{...(hasWorkflow?{assignedWorkflowId:'delivery'}:{assignedAgentId:'builder'}),description:'Reject invalid credentials'}},
      dependencies:{'1':{after:['design'],afterTaskIds:[]}}}]);
    if(hasWorkflow) expect(applications[0]).not.toHaveProperty('fields.1.assignedAgentId');
    expect(applications).toHaveLength(1);expect(tasks[0].status).toBe('backlog');expect(tasks[0].title).toBe('Design sign in');
  });
}

test('a legacy Lead Thread ignores a stale Agent target after handover',async({page})=>{
 const stamp='2026-11-06T00:00:00Z';
 const agents=['ada','bea'].map(id=>({id,displayName:id==='ada'?'Ada':'Bea',executorKind:id==='ada'?'codex':'claude',defaultRole:'implementer',supervisorUserId:'u',enabled:true,availability:'ready',version:1,skills:[],placements:[{id:`p-${id}`,agentId:id,computerId:'computer',daemonNodeId:'node',desiredState:'active',status:'ready'}],createdAt:stamp,updatedAt:stamp}));
 const project={id:'launch',name:'Launch',ownerUserId:'u',computerId:'computer',enabled:true,members:[{agentId:'ada',role:'planner',responsibilities:'Plan',enabled:true},{agentId:'bea',role:'implementer',projectManager:true,responsibilities:'Coordinate',enabled:true}],botAgentId:'bea',managerAgentId:'bea',managerThreadId:'manager-thread',leadAgentId:'bea',version:3,workspaceLayout:'project',workspaceSubpath:'projects/launch',createdAt:stamp,updatedAt:stamp};
 const session={id:'manager-thread',taskGoal:'Launch · Project Bot',projectId:'launch',ownerUserId:'u',participantAgentIds:['ada','bea'],participants:['human'],computerId:'computer',daemonNodeId:'node',status:'completed',phase:'done',agentRuns:[],events:[],artifacts:[],decisions:[],collaborationRounds:[],createdAt:stamp,updatedAt:stamp,execution:{phase:'terminal',executionConfirmed:true,deletionRequested:false,canDelete:true,blockingReason:null,lastConfirmedAt:stamp,nextRecoveryAt:null}};
 const node={id:'node',userId:'u',workspaceId:'host',computerId:'computer',name:'Computer',activeRuns:[],online:true,stale:false,status:'ready',agents:{codex:'ready',claude:'ready'},capabilities:['thread-workspaces','project-workspaces','project-manager','project-manager-mcp']};
 const sent:unknown[]=[];
 await page.addInitScript(()=>localStorage.setItem('relay-web.threadComposerPicks',JSON.stringify({'manager-thread':{kind:'agent',agent:{id:'ada',executorKind:'codex'}}})));
 await page.route('**/api/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  let body:unknown={sessions:[session],agents,projects:[project],nodes:[node],teams:[],tasks:[],skills:[],sandboxes:[]};
  if(path.endsWith('/queue'))body={messages:[],paused:false};
  if(path.endsWith('/auth/me'))body={authenticated:true,user:{id:'u',userId:'u',username:'Fei',role:'user',theme:'light',language:'en'}};
  if(path.endsWith('/threads/manager-thread'))body=session;
  if(path.endsWith('/manager'))body={project,manager:{agentId:'bea',agentName:'Bea',threadId:'manager-thread',reason:null,toolsAvailable:true,candidates:agents},proposals:[]};
  if(path.endsWith('/manager/proposals'))body={proposals:[]};
  if(path.endsWith('/messages')&&route.request().method()==='POST'){sent.push(route.request().postDataJSON());body=session;}
  if(path.endsWith('/events')){await route.fulfill({status:200,contentType:'text/event-stream',body:''});return;}
  await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
 });
 await page.goto('/threads/manager-thread');
 const composer=page.getByRole('textbox',{name:'Message Project Bot',exact:true});await expect(composer).toBeVisible();
 await composer.fill('What changed?');await page.getByRole('button',{name:'Send',exact:true}).click();
 await expect.poll(()=>sent.length).toBe(1);
 // The backend resolves the current Lead. A restored Agent pick must not pin
 // this role-addressed discussion to its previous holder.
 expect(sent[0]).toMatchObject({text:'What changed?',intent:'accomplish'});
 expect(sent[0]).not.toHaveProperty('addressAgentIds');
 expect(sent[0]).not.toHaveProperty('addressTeamId');
});

for (const width of [390, 1440]) {
  test(`optional private bot setup, edit and deletion at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const stamp = "2026-11-06T00:00:00Z";
    const node = { id: "node", userId: "u", workspaceId: "m", name: "Studio", activeRuns: [], capabilities: ["project-workspaces", "project-manager-mcp"], online: true, status: "ready", agents: { codex: "ready" } };
    const project = {
      id: "launch", name: "Autumn launch", ownerUserId: "u", computerId: "device:u:m", enabled: true,
      members: [], botAgentId: null, version: 1, workspaceLayout: "project",
      workspaceSubpath: "projects/launch", createdAt: stamp, updatedAt: stamp,
    };
    const writes: Record<string, unknown>[] = [];
    const badgeRequests: string[] = [];
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      let json: unknown = { sessions: [], agents: [], projects: [project], project, nodes: [node], tasks: [], teams: [], skills: [], sandboxes: [] };
      if (path.endsWith("/auth/me")) json = { authenticated: true, user: { id: "u", userId: "u", username: "Fei", role: "user", language: "en" } };
      if (path.endsWith("/agents/private")) badgeRequests.push(path);
      if (path.endsWith("/manager") && route.request().method() === "PUT") {
        const input = route.request().postDataJSON();
        writes.push(input);
        const bot = input.agent && { ...input.agent, id: "private", enabled: true, modelPolicy: {}, availability: "ready", placements: [] };
        Object.assign(project, {
          version: project.version + 1, taskRecoveryMode: input.taskRecoveryMode, taskUpdatesEnabled: Boolean(bot && input.taskUpdatesEnabled), botAgent: bot, botName: bot?.displayName, botAgentId: bot?.id ?? null,
          members: bot ? [{ agentId: bot.id, enabled: true, role: bot.defaultRole, projectManager: true }] : [],
        });
        json = { project, manager: { candidates: [] }, proposals: [] };
      }
      await route.fulfill({ json });
    });
    await page.goto("/projects/launch");
    const create = page.getByRole("button", { name: "Create Project Bot" });
    await create.click();
    const name = page.getByRole("textbox", { name: /Bot name/ });
    const save = page.getByRole("button", { name: "Save", exact: true });
    await name.fill("Atlas");
    const toggles = page.locator(".routine-toggle");
    await expect(toggles).toHaveCount(2);
    for (const toggle of await toggles.all()) await expect(toggle).toHaveCSS("display", "flex");
    const updates = page.getByRole("switch", { name: "Task updates" });
    await expect(updates).not.toBeChecked();
    const recovery = page.getByRole("combobox", { name: "Task recovery" });
    await expect(recovery).toContainText("Assisted recovery");
    const icons = page.getByRole("radio", { name: /Robot avatar/ });
    await expect(icons).toHaveCount(6);
    await icons.nth(2).click();
    await expect(save).toBeEnabled();
    await page.screenshot({ animations: "disabled", path: testInfo.outputPath(`project-bot-setup-${width}.png`) });
    await save.click();
    const line = page.getByRole("group", { name: "Project Bot", exact: true });
    await expect(line).toContainText("@Atlas");
    await expect(line.locator("img")).toHaveAttribute("src", "/avatars/project-bots/robot-03.svg");
    await expect(line).toContainText("Private");
    await expect(line.getByRole("link")).toHaveCount(0);
    expect(writes[0]).toMatchObject({ expectedVersion: 1, taskRecoveryMode: "assisted", taskUpdatesEnabled: false, agent: { displayName: "Atlas", executorKind: "codex", defaultRole: "planner" } });
    await page.screenshot({ animations: "disabled", path: testInfo.outputPath(`project-bot-dashboard-${width}.png`) });
    const edit = line.getByRole("button", { name: "Manage" });
    await edit.click();
    await expect(name).toHaveValue("Atlas");
    await expect(icons.nth(2)).toBeChecked();
    await recovery.click();
    await page.getByRole("option", { name: "Autonomous recovery" }).click();
    await expect(page.getByText("Full access disables step retries.", { exact: false })).toBeVisible();
    await expect(save).toBeEnabled();
    await icons.nth(4).click();
    await updates.click();
    await name.fill("Atlas II");
    await save.click();
    await expect(line).toContainText("@Atlas II");
    await expect(line.locator("img")).toHaveAttribute("src", "/avatars/project-bots/robot-05.svg");
    await edit.click();
    expect(writes[1]).toMatchObject({ taskUpdatesEnabled: true, taskRecoveryMode: "autonomous" });
    await expect(recovery).toContainText("Autonomous recovery");
    await expect(updates).toBeChecked();
    await page.getByRole("button", { name: "Delete bot" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete bot" }).click();
    await expect(create).toBeVisible();
    expect(writes[2]).toEqual({ expectedVersion: 3, agent: null, automationReportsEnabled: true, taskUpdatesEnabled: true });
    expect(badgeRequests).toEqual([]);
  });
}

for (const status of ["running", "completed"]) {
  test(`a private bot shows its name and avatar in a ${status} thread without a global agent`, async ({ page }) => {
    const running = status === "running";
    const timestamp = "2026-12-16T00:00:00Z";
    const bot = {
      id: "private", displayName: "Atlas", profileImageUrl: running ? "/avatars/project-bots/robot-03.svg" : "/avatars/agents/lorelei-03.svg",
      executorKind: "codex", defaultRole: "planner", enabled: true, availability: "ready", placements: [],
    };
    const project = {
      id: "launch", name: "Launch", ownerUserId: "u", computerId: "computer", enabled: true, version: 1,
      botAgent: bot, botAgentId: bot.id, botName: bot.displayName,
      members: [{ agentId: bot.id, role: "planner", enabled: true, projectManager: true }],
      workspaceLayout: "project", workspaceSubpath: "projects/launch", createdAt: timestamp, updatedAt: timestamp,
    };
    const run = { sessionId: "discussion", timestamp, runId: "run", agent: "codex" };
    const session = {
      id: run.sessionId, projectId: project.id, projectLeadDiscussion: true, ownerUserId: "u",
      taskGoal: "Project progress", participantAgentIds: [bot.id], participants: ["human"],
      status, phase: running ? "codex" : "done", createdAt: timestamp, updatedAt: timestamp,
      agentRuns: [{ id: run.runId, agent: run.agent, logicalAgentId: bot.id, status, startedAt: timestamp, completedAt: running ? undefined : timestamp, artifactIds: [] }],
      events: [
        { ...run, id: "e1", type: "agent.started", logicalAgentId: bot.id },
        { ...run, id: "e2", type: "agent.output", stream: "stdout", text: "Launch is on track.\n" },
        ...(running ? [] : [{ ...run, id: "e3", type: "agent.completed", status, exitCode: 0 }]),
      ],
      artifacts: [], decisions: [], collaborationRounds: [],
      execution: { phase: running ? "running" : "terminal", executionConfirmed: true, deletionRequested: false, canDelete: true },
    };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      let json: unknown = { sessions: [session], projects: [project], project, agents: [], teams: [], tasks: [], nodes: [], skills: [], sandboxes: [], proposals: [] };
      if (path.endsWith("/auth/me")) json = { authenticated: true, user: { id: "u", userId: "u", username: "Fei", role: "user", language: "zh-CN" } };
      if (path.endsWith("/threads/discussion")) json = session;
      if (path.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "" });
      if (path.endsWith("/queue")) json = {
        messages: [{ id: "queued", text: "@Atlas Next steps?", addressAgentIds: ["@project-bot"] }], paused: true,
      };
      await route.fulfill({ json });
    });
    await page.goto("/threads/discussion");
    const reply = page.locator(running ? ".msg-agent.streaming" : ".msg-agent").first();
    await expect(reply.locator(".msg-speaker-name")).toHaveText(bot.displayName);
    await expect(reply.locator(".rail-node-agent img")).toHaveAttribute("src", bot.profileImageUrl);
    await expect(page.locator(".message-queue-recipient-name")).toHaveText("@Atlas");
    await expect(page.locator(".message-queue-recipient img")).toHaveAttribute("src", bot.profileImageUrl);
  });
}
