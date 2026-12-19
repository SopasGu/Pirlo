#!/usr/bin/env bash
# One-time setup for Pirlo's pinned relay. Writes, into DIR:
#   relay-ca.pem   a CA that can vouch only for host.openshell.internal and ADDRESS. Add it to the
#                  OpenShell gateway's additional_ca_bundle and restart the gateway once.
#   relay.pem      the relay's certificate, from that CA
#   relay.key      its private key (mode 600; give it to the controller's user)
# The CA's private key is deleted as soon as the relay certificate is signed, so no other
# certificate can ever be issued from it. Its name constraints limit it even if it were not.
set -euo pipefail
dir=${1:?usage: relay-cert.sh DIR ADDRESS}
address=${2:?usage: relay-cert.sh DIR ADDRESS}
[[ $address =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "ADDRESS must be the IPv4 address sandboxes reach the host at" >&2; exit 1; }
mkdir -p "$dir"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
umask 077
cat > "$work/ca.ext" <<EOF
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
nameConstraints=critical,permitted;DNS:host.openshell.internal,permitted;IP:$address/255.255.255.255
subjectKeyIdentifier=hash
EOF
cat > "$work/leaf.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:host.openshell.internal,IP:$address
authorityKeyIdentifier=keyid
EOF
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -subj "/CN=Pirlo relay CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -keyout "$work/ca.key" -out "$work/ca.self.pem" 2>/dev/null
# Re-sign the CA with its constraints, from the same key.
openssl x509 -in "$work/ca.self.pem" -signkey "$work/ca.key" -days 3650 -extfile "$work/ca.ext" -out "$work/ca.pem" 2>/dev/null
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=host.openshell.internal" \
    -keyout "$work/relay.key" -out "$work/relay.csr" 2>/dev/null
openssl x509 -req -days 3650 -in "$work/relay.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial \
    -extfile "$work/leaf.ext" -out "$work/relay.pem" 2>/dev/null
openssl verify -CAfile "$work/ca.pem" "$work/relay.pem" >/dev/null
umask 022
install -m 644 "$work/ca.pem" "$dir/relay-ca.pem"
install -m 644 "$work/relay.pem" "$dir/relay.pem"
install -m 600 "$work/relay.key" "$dir/relay.key"
# $work, with the CA key, is removed on exit.
echo "Relay certificate ready. CA fingerprint: $(openssl x509 -in "$dir/relay-ca.pem" -noout -fingerprint -sha256 | cut -d= -f2)"
