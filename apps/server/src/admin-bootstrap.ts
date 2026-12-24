import { loadConfig } from './config';
import { openPlatformDatabase } from './platform';
import { IdentityStore } from './identity';
import { SecretBox } from './secrets';
import { stat } from 'node:fs/promises';

/** Run with the exact deployment env while the app is stopped. Never reads a password from argv. */
const username = process.argv[2];
if (!username || process.argv.length !== 3) throw Error('Usage: npm run admin:bootstrap -- <existing-username>');
const config = await loadConfig();
await stat(config.platform.databasePath);
const db = openPlatformDatabase(config.platform.databasePath, new SecretBox(config.platform.masterKey));
const identity = new IdentityStore(db);
try {
  const user = identity.findByUsername(username);
  if (!user) throw Error('operator_account_not_found');
  identity.bootstrapAdmin(user.id);
  console.log('Initial platform administrator explicitly assigned');
} finally {
  identity.close();
  db.close();
}
