# Standalone model judge

Before Wire, no daemon route calls the judge. Exercise the exported module with a
stub SDK stream in an isolated environment. Confirm that the listed line is
returned with its reason and the SDK's input and output token counts; an invalid
line must fail. After Wire, replace this check with an isolated daemon journey
through automatic routing. The Wire slice also removes the temporary judge
entry from `knip.json`.

From the repo root, use the pinned Bun and a fresh isolated scratch directory:

````sh
NODE_ENV=test bun -e '
const {judgeModel} = await import("./packages/daemon/src/lib/neo/packs/model-routing/judge.ts");
const input = {task:{kind:"operate",title:"Proof",instruction:"Complete the task"},ranking:{ranked:[{line:{provider:"anthropic",model:"worker",effort:"low"}}],skipped:[],exhausted:false},routes:[{kind:"operate",lines:[{provider:"anthropic",model:"sonnet"}]}],scope:{},catalog:[{provider:"anthropic",id:"worker",alias:"sonnet",name:"Sonnet",tier:"standard"}],tiers:[{provider:"anthropic",model:"sonnet",tier:"strong"}]};
const model = {provider:"anthropic",model:"judge",source:"setting"};
const query = async function* ({prompt,options}) { if (JSON.parse(prompt).candidates[0].tier !== "strong") throw Error("wrong tier"); if (JSON.parse(prompt).candidates[0].routePosition !== 1) throw Error("wrong route position"); if (options.model !== "judge") throw Error("wrong model"); yield {type:"assistant",message:{content:[{type:"text",text:"```json\n"+JSON.stringify({line:1,reason:"Fits."})+"\n```"}],usage:{input_tokens:12,cache_read_input_tokens:20,cache_creation_input_tokens:5,output_tokens:3}}}; };
const result = await judgeModel(input, model, {ANTHROPIC_MODEL:"ambient"}, query);
if (result.line !== 1 || result.usage.input !== 37 || result.usage.output !== 3) throw Error("wrong judge result");
console.log("judge results: 1; input tokens: 37; output tokens: 3");
'
````
