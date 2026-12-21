// Exercise the installed model service and its actual provider credential.
// This transient harness session is never registered in a user's MARS history.
import { readFileSync } from "node:fs";
const {users} = JSON.parse(readFileSync("/etc/mars/settings.json","utf8"));
const user = "mars-u-" + users[0];
const directory = "/var/lib/" + user + "/workspace";
const password = readFileSync("/etc/mars/" + user + "/internal.key","utf8");
const config = JSON.parse(readFileSync("/etc/mars/" + user + "/model.json","utf8"));
const [providerID,modelID] = config.model.split("/");
async function request(path:string, method:string, body?:unknown) {
  const url = new URL(path,"http://127.0.0.1:18801");
  url.searchParams.set("directory",directory);
  const res = await fetch(url,{method,headers:{
    authorization:"Basic "+btoa("opencode:"+password),"content-type":"application/json"
  },body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(120000)});
  if(!res.ok) throw Error("Model service returned HTTP "+res.status+". Check the provider key, balance and service log.");
  return res.json();
}
const {id} = await request("/session","POST",{title:"Installation check"});
if(typeof id !== "string" || !/^ses_[A-Za-z0-9]+$/.test(id)) throw Error("Could not start installation check");
const path="/session/"+id;
try {
  const reply = await request(path+"/message","POST",{
    model:{providerID,modelID},parts:[{type:"text",text:"Reply with OK. Do not use tools."}]
  });
  if(reply.info?.error || !reply.parts?.some((p:{type:string;text?:string})=>p.type==="text" && p.text?.trim()))
    throw Error("No model reply. Check network access, the provider key and balance, then rerun.");
  console.log("Model replied through the installed service.");
} finally { await request(path,"DELETE"); }

// A cold catalog request can exceed the gateway timeout even after OpenCode has
// answered a prompt. Warm the same route as the app before reporting readiness.
for (const [index, name] of (users as string[]).entries()) {
  const account = "mars-u-" + name;
  const url = new URL("/config/providers", "http://127.0.0.1:" + (18801 + index));
  url.searchParams.set("directory", "/var/lib/" + account + "/workspace");
  const secret = readFileSync("/etc/mars/" + account + "/internal.key", "utf8");
  const headers = { authorization: "Basic " + btoa("opencode:" + secret) };
  for (const timeout of [120000, 15000]) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw Error("Catalog unavailable for " + name + ": HTTP " + response.status);
    const { providers } = await response.json();
    const catalog = providers.find((p: { id: string }) => p.id === providerID)?.models;
    if (!catalog || !Object.keys(config.provider[providerID].models).every(id => Object.hasOwn(catalog, id))) {
      throw Error("Installed model catalog is incomplete for " + name);
    }
  }
}
console.log("Model catalogs are ready for all installed accounts.");
