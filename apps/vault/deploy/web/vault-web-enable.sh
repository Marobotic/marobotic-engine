#!/bin/sh
# Turns on https://vault.marobotic.dev once its DNS A record points here (129.121.150.7):
# gets the Let's Encrypt cert (webroot, no nginx edits by certbot) and installs the full site.
# Safe to run again. Files: /root/vault-web/ (configs), /var/www/vault.marobotic.dev (the UI).
set -e
D=vault.marobotic.dev
HERE=/root/vault-web
IP=$(getent ahostsv4 "$D" | awk 'NR==1{print $1}')
if [ "$IP" != "129.121.150.7" ]; then
  echo "$D resolves to '${IP:-nothing}', not 129.121.150.7: add the A record first (Namecheap > marobotic.dev > Advanced DNS: A, host vault, 129.121.150.7)."
  exit 1
fi
mkdir -p /var/www/letsencrypt
cp "$HERE"/vault-web-headers-common.conf "$HERE"/vault-web-headers.conf "$HERE"/vault-web-proxy.conf /etc/nginx/snippets/
if [ ! -f /etc/letsencrypt/live/$D/fullchain.pem ]; then
  # port 80 only, for the ACME challenge
  cat > /etc/nginx/sites-available/$D <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name $D;
    location ^~ /.well-known/acme-challenge/ { root /var/www/letsencrypt; default_type text/plain; }
    location / { return 404; }
}
EOF
  ln -sf /etc/nginx/sites-available/$D /etc/nginx/sites-enabled/$D
  nginx -t && systemctl reload nginx
  certbot certonly --webroot -w /var/www/letsencrypt -d $D --non-interactive --agree-tos --keep-until-expiring \
    --deploy-hook "systemctl reload nginx"
fi
cp "$HERE"/$D.conf /etc/nginx/sites-available/$D
ln -sf /etc/nginx/sites-available/$D /etc/nginx/sites-enabled/$D
nginx -t && systemctl reload nginx
curl -fsS https://$D/health && echo && echo "https://$D is live"
