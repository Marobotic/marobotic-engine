#!/bin/sh
# Deploys Vault's server and web UI to marobotic.dev bluehost (run from apps/vault, after `node build.mjs`):
#   sh deploy/web/deploy.sh
# The server: /opt/marobotic-vault/server.ts (pm2 vault). The web UI: /var/www/vault.marobotic.dev.
# nginx files go to /root/vault-web; /root/vault-web/vault-web-enable.sh turns the site on (cert + site).
set -e
SSH="ssh -F $HOME/Documents/Droplets/ssh_config bluehost"
STAMP=$(date +%Y%m%d-%H%M%S)
$SSH "cp /opt/marobotic-vault/server.ts /opt/marobotic-vault/server.ts.bak-$STAMP; mkdir -p /root/vault-web /var/www/vault.marobotic.dev.new"
scp -F "$HOME/Documents/Droplets/ssh_config" server/server.ts bluehost:/opt/marobotic-vault/server.ts
scp -F "$HOME/Documents/Droplets/ssh_config" deploy/web/*.conf deploy/web/vault-web-enable.sh bluehost:/root/vault-web/
tar -C dist -cf - . | $SSH "tar -C /var/www/vault.marobotic.dev.new -xf - && rm -rf /var/www/vault.marobotic.dev.old && { [ -d /var/www/vault.marobotic.dev ] && mv /var/www/vault.marobotic.dev /var/www/vault.marobotic.dev.old || true; } && mv /var/www/vault.marobotic.dev.new /var/www/vault.marobotic.dev && chmod +x /root/vault-web/vault-web-enable.sh && pm2 restart vault --update-env >/dev/null && sleep 2 && curl -fsS http://127.0.0.1:8950/health"
echo
echo "deployed (server backup: server.ts.bak-$STAMP)"
