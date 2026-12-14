/**
 * Ensures the boxel-traefik Docker container is running, starting it if needed.
 * Called from environment-mode host scripts before registering with Traefik.
 */

const { execSync } = require('child_process');
const path = require('path');

function ensureTraefik(slug) {
  const scriptPath = path.resolve(
    __dirname,
    '../../../scripts/start-traefik.sh',
  );
  try {
    // the slug tells the script which Synapse belongs to the stack being started
    execSync(`sh "${scriptPath}"`, {
      stdio: 'inherit',
      env: { ...process.env, ENV_SLUG: slug },
    });
  } catch {
    console.error(
      '\n[environment-mode] ERROR: Failed to start Traefik. Is Docker running?\n',
    );
    process.exit(1);
  }
}

module.exports = { ensureTraefik };
