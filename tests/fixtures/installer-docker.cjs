// Minimal Docker CLI stand-in for exercising installer failures without starting services.
const fs = require('node:fs');
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync('engine.json', 'utf8'));
const command = args.slice(0, 2).join(' ');
switch (command) {
  case 'compose version':
    console.log('Docker Compose version v2');
    break;
  case 'compose config': {
    const env = fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : '';
    const secret = env.match(/^JWT_SECRET=(.*)$/m)?.[1]?.trim() || '';
    const project = 'billku-test';
    if (args.at(-1) === 'json') {
      console.log(JSON.stringify({ name: project, services: { api: { container_name: 'billku-api', environment: { JWT_SECRET: secret } } }, volumes: { data: { name: 'billku-data' } } }));
    } else {
      console.log(['name: ' + project, 'services:', '  api:', '    container_name: billku-api', '    environment:',
        '      JWT_SECRET: ' + secret, 'volumes:', '  data:', '    name: billku-data'].join('\n'));
    }
    break;
  }
  case 'volume ls':
    if (state.volume) console.log('billku-data');
    break;
  case 'volume inspect':
    if (args.includes('{{json .Labels}}')) console.log(JSON.stringify({ 'com.docker.compose.project': state.volume }));
    else console.log(state.volume);
    break;
  case 'ps --all':
    if (state.container) console.log('billku-api');
    break;
  case 'container inspect': {
    const labels = { 'com.docker.compose.project': 'billku-test', 'com.docker.compose.project.working_dir': state.container };
    if (args.includes('{{json .Config.Labels}}')) console.log(JSON.stringify(labels));
    else console.log(args[args.indexOf('--format') + 1].includes('working_dir') ? state.container : 'billku-test');
    break;
  }
  case 'compose up':
    if (args.join(' ') !== 'compose up --build --detach --wait') process.exit(2);
    fs.appendFileSync('starts.log', 'up\n');
    process.exitCode = state.upExit || 0;
    break;
  default: throw Error('Unexpected Docker command: ' + command);
}
