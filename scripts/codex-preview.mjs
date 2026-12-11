import { startStandaloneServer } from '../sidecars/turn-lens/main.mjs';

const codexWorkspace = process.argv[2] || process.cwd();
const server = await startStandaloneServer({ codexWorkspace, port: 0 });
console.log(`http://127.0.0.1:${server.address().port}/`);
