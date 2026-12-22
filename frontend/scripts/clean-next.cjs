const fs = require('fs');
const path = require('path');
const target = path.join(__dirname, '..', '.next');
fs.rmSync(target, { recursive: true, force: true });
console.log('removed', target, 'exists now:', fs.existsSync(target));
