// An HTTP flood for door.test.mjs, run as a child process so that its own work does not slow the relayer
// under test: each attacker keeps `conns` connections open to the relayer and pipelines requests on each as
// fast as the socket takes them; a connection that is closed is opened again at once from the next local
// port of the attacker's range (the test maps local ports to the attacker's addresses). Prints its counts
// as one JSON line when it is done.
//   node flood-client.mjs '{"port":1234,"ms":3000,"attackers":[{"from":20000,"to":20999,"conns":16}],"path":"/api/config"}'
import net from 'node:net';

const { port, ms, attackers, path = '/api/config' } = JSON.parse(process.argv[2]);
const one = `GET ${path} HTTP/1.1\r\nHost: relayer\r\n\r\n`;
const chunk = one.repeat(Math.floor(65_536 / one.length));
const end = Date.now() + ms;
const stats = { connects: 0, refused: 0, errors: 0, bytesIn: 0, responses: 0 };

function open(a) {
  if (Date.now() >= end) return;
  const localPort = a.next;
  a.next = a.next >= a.to ? a.from : a.next + 1;
  const c = net.connect({ port, host: '127.0.0.1', localPort });
  let got = 0;
  let live = true;
  const pump = () => {
    while (live && Date.now() < end && c.write(chunk));
  };
  c.on('connect', () => {
    stats.connects++;
    pump();
  });
  c.on('drain', pump);
  c.on('data', (d) => {
    got += d.length;
    stats.bytesIn += d.length;
    for (let i = d.indexOf('HTTP/1.1 '); i >= 0; i = d.indexOf('HTTP/1.1 ', i + 1)) stats.responses++;
  });
  c.on('error', () => {
    stats.errors++;
  });
  c.on('close', () => {
    live = false;
    if (!got) stats.refused++;
    setTimeout(() => open(a), 2);
  });
}

for (const a of attackers) {
  a.next = a.from;
  for (let i = 0; i < a.conns; i++) open(a);
}
setTimeout(() => {
  process.stdout.write(`${JSON.stringify(stats)}\n`);
  process.exit(0);
}, ms + 200);
