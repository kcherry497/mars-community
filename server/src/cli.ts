// Device token admin: bun run server/src/cli.ts token create <name> | token list | token revoke <id>
import { createToken, listTokens, revokeToken } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";

const USAGE = "usage: bun run server/src/cli.ts token create <name> | token list | token revoke <id>";

function run(args: string[]): number {
  const [group, command, arg] = args;
  if (group !== "token" || !command) {
    console.error(USAGE);
    return 2;
  }
  const db = openDb(loadConfig().dbPath);
  try {
    switch (command) {
      case "create": {
        if (!arg) break;
        const { id, token } = createToken(db, arg);
        console.log(`id:    ${id}\nname:  ${arg}\ntoken: ${token}\n(shown once; store it on the device now)`);
        return 0;
      }
      case "list":
        for (const t of listTokens(db)) {
          const state = t.revoked ? `revoked ${new Date(t.revoked).toISOString()}` : "active";
          console.log(`${t.id}\t${t.name}\t${new Date(t.created).toISOString()}\t${state}`);
        }
        return 0;
      case "revoke":
        if (!arg) break;
        if (!revokeToken(db, arg)) {
          console.error(`no active token with id ${arg}`);
          return 1;
        }
        console.log(`revoked ${arg}`);
        return 0;
    }
    console.error(USAGE);
    return 2;
  } finally {
    db.close();
  }
}

process.exit(run(process.argv.slice(2)));
