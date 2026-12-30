'use strict';
// /you in real Chrome at 390 and 1280 px, dark and light: the status bar, the Brain and Lanes sheets, a goal added from
// a lane, no sideways scroll, the bar tucking away on the way down, and a pending Ask answered through the page.
// Skipped without Chrome or with OV_SKIP_BROWSER=1; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error.
const assert=require('assert');
const fs=require('fs');
const path=require('path');
const {boot,done}=require('./helpers/boot');
const chrome=require('./helpers/chrome');
chrome.needChrome('actor-page-chrome');
const REFUSED=/Content Security Policy|Refused to|Uncaught/i;
// Two frames: the page's scroll handler (requestAnimationFrame) has seen where the page is.
const frames='new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))';
(async()=>{
    const t=await boot();
    t.config.baseUrl=t.base;
    const user=t.network.addUser('lea');
    let browser;
    try{
        const a=await t.ctx.day.ensure('user:'+user.subject);
        await t.ctx.day.update(a.owner,{name:'Milo'});
        await t.ctx.day.saveGoal(a.owner,{text:'Find remote design roles that fit my portfolio',lane:'find_work'});
        await t.ctx.day.saveGoal(a.owner,{text:'Brief me on useful changes in design tools',lane:'brief_me'});
        await t.ctx.s.db.query("UPDATE actors SET enabled=true,status='working' WHERE id=$1",[a.id]);
        const goal=(await t.ctx.day.goals(a.owner))[0];
        await t.ctx.s.db.query("INSERT INTO actor_day_journal(id,actor_id,goal_id,owner,text,cost_usd,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)",[t.ctx.s.newId('ajr'),a.id,goal.id,a.owner,'Comparing three remote design roles with your experience.',0.04,t.ctx.s.iso()]);
        await t.ctx.s.db.query('INSERT INTO actor_day_usage(actor_id,goal_id,owner,day,usd) VALUES($1,$2,$3,$4,$5)',[a.id,goal.id,a.owner,t.ctx.s.iso().slice(0,10),0.04]);
        await t.ctx.day.tell(a.owner,'Focus on teams that offer flexible hours.');
        browser=await chrome.launch();
        const out=process.env.ACTOR_SCREENSHOT_DIR;
        if(out)fs.mkdirSync(out,{recursive:true});
        for(const [width,scheme] of [[390,'dark'],[390,'light'],[1280,'dark'],[1280,'light']]){
            const page=await chrome.tab(browser,{base:t.base,width,height:900,scheme,cookies:[chrome.cookie(t.signIn(user))]});
            const apiErrors=[];
            page.on('Network.responseReceived',p=>{if(p.response.url.includes('/api/v1/me/actor')&&p.response.status>=400)apiErrors.push(p.response.status+' '+p.response.url);});
            // The first /you on a fresh server minifies the shared files (5 to 13 s).
            const status=await page.open('/you',{maxMs:30000});
            assert.equal(status,200,await page.innerText('body'));
            assert.ok(await page.count('#ay-now'),'Actor page missing: '+await page.url()+' '+String(await page.innerText('body')).slice(0,500));
            await page.until('Boolean(window.OpenVibeThemeLoader)',{timeout:30000});
            await page.evaluate(`window.OpenVibeThemeLoader.apply(${JSON.stringify(scheme==='light'?'daylight':'vibe')})`);
            await page.waitFor('#ay-now');
            assert.equal(await page.scrollWidth(),width,'no horizontal scroll at '+width+' '+scheme);
            assert.equal(await page.text('.ay-state'),'Working');
            // The model is under More in the status bar (it was a chip on a row of its own).
            await page.click('.ay-more > summary');
            await page.click('[data-ovk-sheet="#ay-brain"]');
            await page.waitFor('#ay-brain[open]');
            assert.ok(!(await page.innerText('#ay-brain')).includes('Uncensored'));
            await page.click('#ay-brain [data-ovk-close]');
            await page.click('[data-ovk-sheet="#ay-lanes"]');
            await page.waitFor('#ay-lanes[open]');
            assert.equal(await page.count('[data-lane]'),6);
            await page.click('[data-lane="watch_deals"]');
            await page.waitFor('#ay-goal-editor[open]');
            await page.fill('#ay-goal-form [name=text]','Watch the price of a desk lamp');
            await page.click('#ay-goal-form button[type=submit], #ay-goal-form button:not([type])');
            await page.until("!document.getElementById('ay-goal-editor').open",{what:'the goal editor to close'}).catch(async err=>{throw new Error(err.message+' Notice: '+await page.text('#ay-notice')+' Invalid: '+await page.evaluate("[...document.querySelectorAll('#ay-goal-form :invalid')].map(n=>n.name+':'+n.validationMessage).join(';')"));});
            await page.until("document.getElementById('ay-goals').textContent.includes('Watch the price of a desk lamp')");
            await page.evaluate('window.scrollTo(0,0)');
            assert.equal(await page.scrollWidth(),width,'no overflow after updating goals at '+width+' '+scheme);
            if(out)await page.screenshot(path.join(out,'actor-'+width+'-'+scheme+'.png'),{fullPage:true});
            await page.click('.ay-more > summary');
            await page.click('[data-ovk-sheet="#ay-brain"]');
            await page.waitFor('#ay-brain[open]');
            await page.click('#ay-brain [data-ovk-close]');
            // The status bar tucks away while scrolling down and comes back on the way up (the owner, 11-15: it sat over
            // the card under it and cut "Add earnings").
            const room=await page.evaluate('document.documentElement.scrollHeight-innerHeight');
            if(room>300){
                await page.evaluate('window.scrollTo(0,0)');
                await page.evaluate(frames);
                await page.evaluate('window.scrollTo(0,Math.min(600,document.documentElement.scrollHeight-innerHeight))');
                await page.until("document.querySelector('.ay-bar').classList.contains('is-tucked')",{timeout:3000,what:'the bar to tuck away'});
                await page.evaluate('window.scrollBy(0,-200)');
                await page.until("!document.querySelector('.ay-bar').classList.contains('is-tucked')",{timeout:3000,what:'the bar to come back'});
                await page.evaluate('window.scrollTo(0,0)');
            }
            const added=(await t.ctx.day.goals(a.owner)).find(g=>g.text==='Watch the price of a desk lamp');
            await t.ctx.day.removeGoal(a.owner,added.id);
            if(apiErrors.length)process.stderr.write('Actor API '+apiErrors.join('; ')+'\n');
            assert.deepEqual(page.errors(REFUSED),[]);
            await page.close();
        }
        // A real pending Ask, answered by the page through the scoped API.
        const calls=[];
        t.ctx.day.asks=async()=>[];
        const actualPage=t.ctx.day.pageData;
        t.ctx.day.pageData=async owner=>{
            const d=await actualPage(owner);
            d.actor.asks=calls.length?[]:[{id:'ask_test',kind:'answer_question',text:'Which city should I use?',options:['Paris','Berlin'],evidence:{text:'These are the two cities on your shortlist.'}}];
            return d;
        };
        const actualAnswer=t.ctx.day.answer;
        t.ctx.day.answer=async(owner,id,body)=>{calls.push({owner,id,text:body.text});return{answered:true};};
        const pg=await chrome.tab(browser,{base:t.base,width:390,height:900,cookies:[chrome.cookie(t.signIn(user))]});
        await pg.open('/you');
        await pg.click('[data-answer="ask_test"][data-text="Berlin"]');
        await pg.until('!document.querySelector(\'[data-answer="ask_test"]\')',{what:'the answered Ask to go'});
        assert.deepEqual(calls,[{owner:a.owner,id:'ask_test',text:'Berlin'}]);
        t.ctx.day.answer=actualAnswer;
        await pg.close();
    }finally{if(browser)await browser.close();await t.close();}
})().then(()=>done()).catch(e=>{process.stderr.write((e.stack||String(e))+'\n');process.exit(1);});
