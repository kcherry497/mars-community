import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { parseEnv } from "node:util";

const etc = "/etc/mars";
const app = "/opt/mars/current";
const bun = "/opt/mars/bin/bun";
const settings: {address:string; users:string[]} = JSON.parse(readFileSync(etc+"/settings.json","utf8"));
const origin = "https://" + settings.address + ":8443";
const run = (cmd:string, args:string[]) => execFileSync(cmd,args,{stdio:["ignore","pipe","inherit"]});
function directory(path:string, group:string, mode:string, owner="root") {
  run("install",["-d","-o",owner,"-g",group,"-m",mode,path]);
}
function serviceUser(name:string, containerId:number) {
  if (Bun.spawnSync(["id","-u",name]).exitCode !== 0)
    run("useradd",["--system",...(container ? ["--uid",String(containerId)] : []),"--user-group","--no-create-home","--shell","/usr/sbin/nologin",name]);
}
function write(path:string, value:string, mode=0o600) { writeFileSync(path,value,{mode}); }
const units:string[]=[];
const container = process.argv.includes("--container");
const children: Bun.Subprocess[] = [];
interface Service { cwd?:string; env?:Record<string,string>; file?:string; credential?:boolean }
function unit(name:string, user:string, cmd:string[], service:Service = {}) {
  const cwd = service.cwd ?? app;
  if (container) {
    if (service.credential) {
      const credentials = "/run/credentials/"+name+".service";
      directory(credentials,user,"0750");
      run("install",["-o","root","-g",user,"-m","0440","/run/mars-private/provider.key",credentials+"/oathbreaker"]);
    }
    const env = service.file ? parseEnv(readFileSync(service.file,"utf8")) : {};
    children.push(Bun.spawn(["setpriv","--reuid",user,"--regid",user,"--init-groups","--no-new-privs","--",...cmd], {
      cwd, env:{PATH:"/opt/mars/bin:/usr/bin:/bin",...env,...service.env}, stdin:"ignore",stdout:"inherit",stderr:"inherit",
    }));
    return;
  }
  const lines = ["WorkingDirectory="+cwd, ...Object.entries(service.env ?? {}).map(([k,v])=>"Environment="+k+"="+v)];
  if (service.file) lines.push("EnvironmentFile="+service.file);
  if (service.credential) lines.push("LoadCredential=oathbreaker:"+etc+"/provider.key");
  lines.push("ExecStart="+cmd.join(" "));
  write("/etc/systemd/system/"+name+".service",[
    "[Unit]","Description=MARS "+name,"After=network-online.target","[Service]",
    "User="+user,"Group="+user,"WorkingDirectory="+app,"UMask=0077","NoNewPrivileges=yes",
    "ProtectHome=yes","ProtectSystem=strict","PrivateTmp=yes","PrivateDevices=yes","StateDirectory="+user,
    "StateDirectoryMode=0700","Restart=on-failure","RestartSec=2",...lines,"[Install]","WantedBy=multi-user.target",""
  ].join("\n"),0o644);
  units.push(name+".service");
}
const front="mars-auth";
serviceUser(front,20000);
if (container) directory("/var/lib/"+front,front,"0700",front);
directory(etc+"/router",front,"0750");
const routes:Record<string,unknown>={};
for(const [index,name] of settings.users.entries()) {
  const user="mars-u-"+name, home="/var/lib/"+user, work=home+"/workspace", cfg=etc+"/"+user;
  const gatewayPort=18701+index, modelPort=18801+index, ocUnit=user+"-model.service";
  serviceUser(user,20001+index);
  directory(home,user,"0700",user);
  for(const sub of ["workspace","data","model"]) directory(home+"/"+sub,user,"0700",user);
  directory(cfg,user,"0750");
  const passFile=cfg+"/internal.key";
  if(!existsSync(passFile)) write(passFile,randomBytes(32).toString("hex"));
  const password=readFileSync(passFile,"utf8");
  const provider=JSON.parse(readFileSync(app+"/deploy/provider.json","utf8").replaceAll("HOME_PATH",home+"/model").replaceAll("WORK_PATH",work).replaceAll("UNIT",ocUnit));
  write(cfg+"/model.json",JSON.stringify(provider),0o644);
  if (container) { run("chown",["root:"+user,cfg+"/model.json"]); run("chmod",["0640",cfg+"/model.json"]); }
  write(cfg+"/model.env","OPENCODE_SERVER_USERNAME=opencode\nOPENCODE_SERVER_PASSWORD="+password+"\n");
  unit(user+"-model",user,[app+"/node_modules/opencode-linux-x64-baseline/bin/opencode","serve","--hostname","127.0.0.1","--port",String(modelPort)], {
    cwd:work, env:{HOME:home+"/model",PATH:"/opt/mars/bin:/usr/bin:/bin",OPENCODE_CONFIG:cfg+"/model.json",
      OPENCODE_DISABLE_CLAUDE_CODE:"1",OPENCODE_DISABLE_EXTERNAL_SKILLS:"1"}, file:cfg+"/model.env", credential:true });
  const providerID="oathbreaker";
  const catalog: Record<string,{name:string;modalities?:{input?:string[]}}> = provider.provider.oathbreaker.models;
  const models=Object.entries(catalog).map(([modelID,v])=>({providerID,modelID,name:v.name,vision:v.modalities?.input?.includes("image") ?? false}));
  write(cfg+"/gateway.env",["IA_HOST=127.0.0.1","IA_ALLOWLIST=127.0.0.0/8,::1","IA_PORT="+gatewayPort,
    "IA_DATA_DIR="+home+"/data","IA_WORKSPACE="+work,"IA_OPENCODE_URL=http://127.0.0.1:"+modelPort,
    "IA_OPENCODE_PASSWORD="+password,"IA_DEFAULT_MODEL="+provider.model,"IA_MODELS='"+JSON.stringify(models)+"'",""].join("\n"));
  const tokenFile=etc+"/router/"+name+".key";
  if(!existsSync(tokenFile)){
    const code='import {openDb} from "./server/src/db";import {createToken} from "./server/src/auth";const db=openDb(process.argv[1]);process.stdout.write(createToken(db,"account-router").token);db.close()';
    const token=run("runuser",["-u",user,"--",bun,"-e",code,home+"/data/gateway.db"]).toString();
    write(tokenFile,token);
  }
  run("chown",["root:"+front,tokenFile]);run("chmod",["0640",tokenFile]);
  routes[name]={port:gatewayPort,tokenFile};
  unit(user+"-gateway",user,[bun,app+"/server/src/main.ts"],{file:cfg+"/gateway.env"});
}
const config=etc+"/router/accounts.json";
write(config,JSON.stringify({origin,port:8443,database:"/var/lib/"+front+"/accounts.db",users:routes,sender:"mars@localhost.invalid"}));
run("chown",["root:"+front,config]);run("chmod",["0640",config]);
run("chown",["root:"+front,etc+"/tls/server.key"]);run("chmod",["0640",etc+"/tls/server.key"]);
unit(front,front,[bun,app+"/server/src/accounts/front.ts",config],{env:{MARS_USERS:settings.users.join(","),...(container ? {MARS_BIND:"0.0.0.0"} : {})}});
if (!container) {
  run("systemctl",["daemon-reload"]);
  run("systemctl",["enable",...units]);
  run("systemctl",["restart",...units]);
}
for(const route of Object.values(routes) as {port:number;tokenFile:string}[]) {
  let ready=false;
  for(let n=0;n<90;n++) {
    try {
      const res=await fetch("http://127.0.0.1:"+route.port+"/v1/ready",{headers:{authorization:"Bearer "+readFileSync(route.tokenFile,"utf8")},signal:AbortSignal.timeout(4000)});
      if(res.ok && (await res.json()).ready){ready=true;break;}
    } catch {}
    await Bun.sleep(1000);
  }
  if(!ready) throw Error("Gateway failed readiness. Check journalctl -u 'mars-*'.");
}
if (container) {
  write("/run/mars-ready","ready\n");
  console.log("MARS ready at "+origin);
  await Promise.race(children.map(child=>child.exited));
  throw Error("A MARS service exited");
}
