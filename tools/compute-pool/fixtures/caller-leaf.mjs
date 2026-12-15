// A compute run whose caller is about to be killed (orphan.test.mjs): watches its ancestors (caller.mjs) and reports
// over TCP. argv: <port>. Sends "ready <json>" once watching and "gone <json>" when an ancestor exits, then exits.
import net from "node:net";
import { watchCaller } from "../caller.mjs";

const sock = net.connect(Number(process.argv[2]), "127.0.0.1");
const w = watchCaller((g) => sock.end(`gone ${JSON.stringify(g)}\n`, () => process.exit(0)));
w.ready.then((r) => sock.write(`ready ${JSON.stringify(r)}\n`));
// Kept alive by the socket until the caller is gone.
