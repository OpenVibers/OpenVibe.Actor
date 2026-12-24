'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const http = require('node:http');
const { once } = require('node:events');
const { render } = require('../server/day/page');
const SAME = { 'sec-fetch-site':'same-origin' };
// A local OpenVibe.Run stand-in: the desk the page's sign-in fixture starts is a real session bound to its task, so the
// handoff's attachment check (computers.attachedSession) sees it running for that task.
const sessions = new Map();
const runMock = http.createServer(async (req, res) => {
    const send = (data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const subject = req.headers['x-ov-subject'];
    if (!subject || !req.headers.authorization) return send({}, 403);
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path === '/api/v1/sessions' && req.method === 'POST') {
        let body = ''; for await (const chunk of req) body += chunk;
        const session = { id: 'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A', task_id: JSON.parse(body).task_id, state: 'running' };
        sessions.set(subject, session);
        return send(session, 201);
    }
    const m = /^\/api\/v1\/sessions\/(ses_[0-9A-Z]{26})(\/[a-z/]+)?$/.exec(path);
    const session = sessions.get(subject);
    if (!m || !session || session.id !== m[1]) return send({}, 404);
    if (!m[2] && req.method === 'GET') return send(session);
    if (m[2] && req.method === 'POST') return send({ ok: true });
    return send({}, 404);
});
(async()=>{
    runMock.listen(0, '127.0.0.1');
    await once(runMock, 'listening');
    const runUrl = 'http://127.0.0.1:' + runMock.address().port;
    const t = await boot({env:{ACTOR_CHECKPOINT_KEY:crypto.randomBytes(32).toString('hex'),ACTOR_A4_MODEL_SWITCH:'0',ACTOR_RUN_URL:runUrl,ACTOR_BOT_URL:runUrl}});
    try {
        const user=t.network.addUser('you'), other=t.network.addUser('other');
        const api=(path='',json,method)=>t.get('/api/v1/me/actor'+path,{as:user,json,method,headers:SAME});
        const a=(await api()).json();
        // A drawn face (11-15, edit your Actor in the menu): one of the menu's shapes in a hue; anything else is refused.
        let f=await api('',{avatar:{blob:{hue:300,shape:'pebble'}}},'PATCH');assert.equal(f.status,200,f.text);
        assert.deepEqual((await api()).json().avatar,{blob:{hue:300,shape:'pebble'}});
        for(const bad of [{blob:{hue:400,shape:'round'}},{blob:{hue:10,shape:'star'}},{blob:{hue:10,shape:'round',url:'x'}}]){f=await api('',{avatar:bad},'PATCH');assert.equal(f.status,422,JSON.stringify(bad));}
        f=await api('',{avatar:null},'PATCH');assert.equal(f.status,200,f.text);
        const base={actor:a,models:[{id:'test/uncensored@1',name:'Uncensored model'}]};
        assert.match(render(base),/data-state="Paused"/);
        for(const status of ['working','resting']){
            const actor={...a,enabled:true,status,now:{...a.now,current_step:'Reading the page',next:{goal:'goal',text:'Find a useful opening',at:new Date().toISOString()}}};
            assert.match(render({...base,actor}),new RegExp('data-state="'+(status==='working'?'Working':'Resting')+'"'));
            if(status==='resting')assert.match(render({...base,actor}),/Do it now/);
            else {assert.doesNotMatch(render({...base,actor}),/id="ay-screen"/);assert.match(render({...base,actor,session_id:'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A'}),/id="ay-screen"/);}
        }
        assert.doesNotMatch(render(base),/Uncensored/);
        const computer = render(base);
        assert.match(computer, /data-ov-machines[^>]*data-needs="desktop"[^>]*data-name="machine_id"/);
        assert.doesNotMatch(computer, /Link machine ID/);
        assert.match(render(base, { machine: 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A' }), /data-value="dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A"/);
        assert.doesNotMatch(render({...base, actor:{...a, active_task:'tsk_01J8Z4M2Q0R7T9YV3K6N8P1W2A'}, model_switch_enabled:false}),/ay-run-model/);
        // On: one row in Now. The label says what it changes, the button is one word, the choices are grouped by who runs
        // them and named as the chat's model menu names them.
        const sw = render({...base, actor:{...a, active_task:'tsk_01J8Z4M2Q0R7T9YV3K6N8P1W2A'}, model_switch_enabled:true});
        assert.match(sw, /<label for="ay-run-model-pick">Model for the next step<\/label>/);
        assert.match(sw, /<optgroup label="On OpenVibe"><option value="auto"[^>]*>Automatic<\/option>/);
        assert.match(sw, /<optgroup label="Your own keys"><option value="own:openai"[^>]*>Your OpenAI key<\/option>/);
        assert.match(sw, /<optgroup label="Your own machines"><option value="own:link"[^>]*>Your computer<\/option>/);
        assert.match(sw, /<button class="ovk-btn ovk-btn--quiet">Switch<\/button>/);
        assert.doesNotMatch(sw, /Your (openai|link)</, 'no raw provider ids as labels');
        assert.match(render({...base, actor:{...a, active_task:'tsk_01J8Z4M2Q0R7T9YV3K6N8P1W2A'}, active_run:{brain:'openvibe'}, model_switch_enabled:true}),/option value="openvibe" selected/);
        assert.match(render({...base,actor:{...a,adult_opt_in:true}}),/Uncensored/);
        assert.match(render({...base,actor:{...a,asks:[{id:'ask',kind:'sign_in',text:'Sign in to the site',options:['Sign in on its screen','Done']} ]}}),/Waiting for you/);
        // An approval's refusal controls both decline (public/js/you.js sends data-decline to /decline); only Approve answers.
        const approveHtml=render({...base,actor:{...a,asks:[{id:'ask_x',kind:'approve_action',text:'Run a command on your computer',options:['Approve','Decline'],evidence:{label:'Run a command on your computer'}}]}});
        assert.match(approveHtml,/<button[^>]*data-answer="ask_x" data-text="Approve">Approve<\/button>/);
        assert.match(approveHtml,/<button[^>]*data-decline="ask_x" data-option="Decline">Decline<\/button>/);
        assert.match(approveHtml,/<button[^>]*data-decline="ask_x" data-option="Not now">Not now<\/button>/);
        assert.doesNotMatch(approveHtml,/data-text="Decline"/,'Decline never posts an answer');
        const page=await t.get('/you',{as:user});assert.equal(page.status,200,page.text);assert.match(page.text,/ovt-composer/);
        // 11-15 (the owner's shot: "No computer" twice, a plain select, two Adds): where it works is three cards, the computers
        // only for "Your computer", one Save.
        assert.equal((page.text.match(/<label class="ay-place"><input type="radio" name="kind"/g)||[]).length,3,'three places');
        assert.ok(!/<select name="kind">/.test(page.text),'no plain select');
        assert.ok(!/Save computer/.test(page.text),'one Save');
        assert.equal((await t.get('/you')).status,302);
        // The menu's "Name, face and rules" link (/me, 11-15) reaches your Actor.
        const me=await t.get('/me?tab=rules',{as:user,redirect:'manual'});assert.equal(me.status,301);assert.equal(me.headers.get('location'),'/you?tab=rules');
        const g=(await api('/goals',{text:'Find a useful job',lane:'find_work',schedule:{days:[1,2,3,4,5],start:9,end:17,zone:'America/Los_Angeles'}})).json();
        assert.deepEqual(g.schedule.days,[1,2,3,4,5]);
        assert.equal((await api('/goals/'+g.id,{schedule:{days:[],start:9,end:17,zone:'UTC'}},'PATCH')).status,422);
        assert.equal((await api('/do-now',{})).status,409,'off remains off');
        const msg=await api('/tell',{text:'Use my notes',attachments:[{name:'notes.txt',text:'Focus on remote work.'}]});assert.equal(msg.status,201,msg.text);
        assert.equal((await api('/earnings',{text:'Paid project',usd:40,confirmed:false})).status,422);
        assert.equal((await api('/earnings',{text:'Paid project',usd:40,confirmed:true})).status,201);
        const data=(await api('/page')).json();assert.equal(data.messages[0].attachments[0].name,'notes.txt');assert.equal(data.earnings[0].usd,40);
        assert.equal((await api('/runs/tsk_01J8Z4M2Q0R7T9YV3K6N8P1W2A/model',{model:'openvibe'})).status,404,'model switching stays off unless the owner enables its switch');
        assert.equal((await t.get('/api/v1/me/actor/page',{as:other})).json().earnings.length,0);
        const schedule=require('../server/day/schedule');assert.equal(schedule.open(g.schedule,Date.parse('2026-11-09T18:00:00Z')),true);assert.equal(schedule.open(g.schedule,Date.parse('2026-11-08T18:00:00Z')),false);
        const calls=[];
        t.ctx.computers.personSession=async(...args)=>{calls.push(args);return{saved:true};};
        const r=await t.ctx.s.db.maybe('SELECT id FROM actors WHERE owner=$1',['user:'+user.subject]);
        // The ordinary day test covers full park/resume; sign-in also carries the screen and saves before answering.
        await api('',{computer:{kind:'openvibe'}},'PATCH');
        await api('/resume',{});
        // The desk is started (an approved step) before it is handed over: the handoff only accepts this task's attached screen.
        t.providers.state.smart='tool';t.providers.state.script=[
            {content:'Opening the desk.',tool_calls:[{id:'desk-start',type:'function',function:{name:'computer_desk',arguments:JSON.stringify({machine:'any',action:'start'})}}]},
            {content:'Please sign in.',tool_calls:[{id:'ask-city',type:'function',function:{name:'hand_to_person',arguments:JSON.stringify({machine:'any',what:'Sign in on this screen'})}}]}];
        const tomorrow=(new Date().getUTCDay()+1)%7;
        await t.ctx.s.db.query('UPDATE actor_day_goals SET schedule=$2::jsonb WHERE id=$1',[g.id,JSON.stringify({days:[tomorrow],start:0,end:24,zone:'UTC'})]);
        const immediate=await api('/do-now',{goal:g.id});assert.equal(immediate.status,200,immediate.text);
        const ids=[immediate.json().active_task];assert.ok(ids[0],'Do it now runs outside the usual hours');
        const pendingAsk=async(kind)=>{const until=Date.now()+15000;while(Date.now()<until){const found=(await t.ctx.day.asks('user:'+user.subject)).find(x=>x.kind===kind);if(found)return found;await new Promise(r=>setTimeout(r,25));}return null;};
        const start=await pendingAsk('approve_action');
        assert.ok(start,'starting the desk asks first');
        assert.equal((await api('/asks/'+start.id+'/answer',{text:'Approve'})).status,200);
        const q=await pendingAsk('sign_in');
        assert.ok(q,'the attached desk is handed over');
        assert.equal(sessions.get(user.subject)?.task_id,ids[0],'the handed-over screen is this task\'s own session');
        await api('/tell',{text:'Use the newer notes',attachments:[{name:'next.txt',text:'Only remote roles.'}]});
        const incoming=await t.ctx.day.stepMessages(ids[0]);
        assert.equal(incoming.length,1);assert.equal(incoming[0].text,'Use the newer notes');
        assert.equal((await t.ctx.day.stepMessages(ids[0])).length,1,'a crash before saving still delivers the message');
        assert.equal((await t.ctx.day.stepMessages(ids[0],incoming.map(m=>m.id))).length,0,'saved steps do not repeat messages');
        const snapshots=require('../server/runtime/checkpoint-state');
        assert.deepEqual(snapshots.restore(snapshots.snapshot({dayMessageIds:incoming.map(m=>m.id)})).dayMessageIds,incoming.map(m=>m.id));
        assert.equal(q.kind,'sign_in');assert.ok(q.options.includes('Done'));
        const parkedUntil=Date.now()+5000; let parked;
        while(Date.now()<parkedUntil){parked=await t.ctx.s.db.maybe('SELECT w.remaining_ms FROM actor_waits w JOIN actor_day_asks q ON q.wait_id=w.id WHERE q.id=$1',[q.id]);if(parked?.remaining_ms!=null)break;await new Promise(r=>setTimeout(r,20));}
        assert.ok(parked.remaining_ms>0,'sign-in parks the task and stops its clock');
        assert.equal(await t.ctx.day.retainDesk(ids[0]),true);
        const answer=await api('/asks/'+q.id+'/answer',{text:'Done'});assert.equal(answer.status,200,answer.text);
        assert.deepEqual(calls.slice(0,2).map(c=>c[2]),['save','back']);
        assert.equal(await t.ctx.day.retainDesk(ids[0]),false);
        await api('/pause',{});
    }finally{await t.close();runMock.close();}
})().then(()=>done()).catch(e=>{process.stderr.write((e.stack||String(e))+'\n');runMock.close();process.exit(1);});
