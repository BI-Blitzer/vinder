// Checks every script parses, and that the files the manifest and pages name exist.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const problems = [];

const files = fs.readdirSync(root, { recursive: true })
  .map(file => file.split(path.sep).join('/'))
  .filter(file => !/^(\.git|node_modules)\//.test(file));

const scripts = files.filter(file => file.endsWith('.js'));
for (const file of scripts) {
  try {
    new vm.Script(fs.readFileSync(path.join(root, file), 'utf8'), { filename: file });
  } catch (e) {
    problems.push(`${file}: ${e.message}`);
  }
}

const mustExist = (from, file) => {
  if (!files.includes(file)) problems.push(`${from} names ${file}, which doesn't exist`);
};

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
mustExist('manifest.json', manifest.background.service_worker);
mustExist('manifest.json', manifest.side_panel.default_path);
Object.values({ ...manifest.icons, ...manifest.action.default_icon }).forEach(icon => mustExist('manifest.json', icon));

for (const page of files.filter(file => file.endsWith('.html'))) {
  const html = fs.readFileSync(path.join(root, page), 'utf8');
  for (const [, src] of html.matchAll(/<script src="([^"]+)"/g)) {
    mustExist(page, path.posix.join(path.posix.dirname(page), src));
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`${scripts.length} scripts parse, and every file they need is there`);
