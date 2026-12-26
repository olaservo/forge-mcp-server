import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { EventLog } from "../event-log.js";
import { ChatFollower, createHelperServer, readHelperSession } from "../helper.js";
import { fileLog, logEmitted } from "../log.js";

const log = fileLog();
const events = new EventLog();
logEmitted(events, log);
// One follower for the process, whatever number of sessions a client opens.
new ChatFollower(() => readHelperSession(), events).start();
void serveStdio(() => createHelperServer({ events, log, follow: false }));
