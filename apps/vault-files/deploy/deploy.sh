#!/bin/sh
# Puts Vault-Files live on marobotic.dev (from apps/vault-files, after `node build.mjs`): sh deploy/deploy.sh [ssh alias]
# The first run makes the user, the Drive mount, the services and the certificate; later ones replace the server and the page.
set -e
H=${1:-bluehost}
# Ubuntu's Node runs no TypeScript
../../node_modules/.bin/esbuild server/server.ts --platform=node --format=esm --target=node22 --outfile=server/dist/server.mjs --log-level=warning
tar -cf - server/dist deploy dist | ssh -o BatchMode=yes "$H" 'set -e
  T=$(mktemp -d); tar -C "$T" -xf -; cd "$T"; D=files.marobotic.dev
  id vault-files >/dev/null 2>&1 || useradd --system --home /var/lib/vault-files --shell /usr/sbin/nologin vault-files
  mkdir -p /opt/vault-files /mnt/vault-files /var/www/letsencrypt
  sed "s/=UID/=$(id -u vault-files)/; s/=GID/=$(id -g vault-files)/" deploy/vault-files-gdrive.service > /etc/systemd/system/vault-files-gdrive.service
  cp deploy/vault-files.service /etc/systemd/system/
  [ -f /opt/vault-files/server.mjs ] && cp /opt/vault-files/server.mjs /opt/vault-files/server.mjs.old
  cp server/dist/server.mjs /opt/vault-files/server.mjs; rm -f /opt/vault-files/server.ts
  mkdir -p /etc/marobotic; [ -f /etc/marobotic/vault-files.env ] || echo "FILES_OWNERS=" > /etc/marobotic/vault-files.env
  systemctl daemon-reload; systemctl enable -q vault-files-gdrive vault-files
  systemctl is-active -q vault-files-gdrive || systemctl start vault-files-gdrive
  systemctl restart vault-files
  chmod -R a+rX dist; rm -rf /var/www/$D.old; [ -d /var/www/$D ] && mv /var/www/$D /var/www/$D.old; cp -r dist /var/www/$D; chmod 755 /var/www/$D
  cp deploy/files-headers.conf deploy/files-proxy.conf /etc/nginx/snippets/
  if [ ! -f /etc/letsencrypt/live/$D/fullchain.pem ]; then
    printf "server { listen 80; listen [::]:80; server_name $D; location ^~ /.well-known/acme-challenge/ { root /var/www/letsencrypt; default_type text/plain; } location / { return 404; } }\n" > /etc/nginx/sites-available/$D
    ln -sf /etc/nginx/sites-available/$D /etc/nginx/sites-enabled/$D; nginx -t 2>&1 | tail -1; systemctl reload nginx
    certbot certonly --webroot -w /var/www/letsencrypt -d $D --non-interactive --agree-tos --keep-until-expiring --deploy-hook "systemctl reload nginx" 2>&1 | tail -3
  fi
  cp deploy/$D.conf /etc/nginx/sites-available/$D; ln -sf /etc/nginx/sites-available/$D /etc/nginx/sites-enabled/$D
  nginx -t 2>&1 | tail -1; systemctl reload nginx; rm -rf "$T"; sleep 2; curl -fsS https://$D/health; echo'
