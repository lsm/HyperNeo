import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
const[port,run,daemonPort]=process.argv.slice(2);assert.notEqual(port,'8399');
const{chromium}=createRequire(import.meta.url)('playwright');
const browser=await chromium.launch({headless:true,executablePath:process.env.VERIFY_BROWSER});const evidence=[];
try{
 const pairing=await browser.newContext();
 const base=`http://127.0.0.1:${daemonPort}`;
 const redeemed=await pairing.request.post(`${base}/pair`,{headers:{origin:base},data:{code:process.env.PAIR_CODE,name:'Synthetic quote browser'}});
 assert.equal(redeemed.status(),200);
 const storageState=await pairing.storageState();
 await pairing.close();
 for(const width of[402,1280]){
 const page=await browser.newPage({storageState,viewport:{width,height:900}});await page.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
 await page.goto(`http://127.0.0.1:${port}/neo`);
 const quotes=[];for(const[kind,id,text]of[['question','new-card','Replacement choice'],['question','old-card','Earlier choice'],['ask','synthetic-ask','Synthetic work card']]){
  const quote=page.locator(`[data-reply-to="${kind}:${id}"] [data-quote-bar]`);await quote.waitFor();const body=await quote.innerText();assert(body.includes(text),body);assert(body.includes('Neo'),body);assert(!body.includes('Original message unavailable'),body);quotes.push(body);
 }
 await page.screenshot({path:`${run}/evidence/card-quotes-${width}.png`,animations:'disabled'});
 if(width<800)await page.getByRole('button',{name:/^Your work/}).click();
 const card=page.locator('[data-ask="synthetic-ask"]:visible');
 await card.getByRole('button',{name:/^All/}).click();
 const dialog=page.getByRole('dialog',{name:'Synthetic work card'});
 const recorded=dialog.locator('#neo-ref-question-new-card');
 const words=recorded.getByText('I would keep this one.',{exact:true});
 await words.waitFor();
 assert.match(await recorded.locator('[data-question-answer]').innerText(),/Keep/);
 assert.equal(await recorded.getByText(/Relayed by|^Neo$/).count(),0);
 await page.screenshot({path:`${run}/evidence/recorded-reply-${width}.png`,animations:'disabled'});
 evidence.push({width,quotes,recorded:await recorded.innerText()});
 await page.close();
}}finally{await browser.close();writeFileSync(`${run}/evidence/web.json`,JSON.stringify(evidence,null,2));}
