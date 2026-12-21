// Run locally as mars-auth. Redirect stdout into a private file for the intended person.
import { Database } from "bun:sqlite";
import { Accounts } from "../server/src/accounts/store";

const [database, name] = process.argv.slice(2);
if (!database || !name) throw Error("Usage: bun deploy/enroll.ts DATABASE USERNAME");
const db = new Database(database, { readwrite: true });
try {
  const accounts = new Accounts(db, async () => { throw Error("Local enrollment does not send mail"); });
  process.stdout.write(accounts.issueEnrollment(name) + "\n");
} finally { db.close(); }
