"""Read-only local preflight for a UniFi trial. Run on the dedicated control VM."""
import argparse
import ipaddress
import socket
import ssl
import sys


def lan_address(value):
    ip = ipaddress.IPv4Address(value)
    if not any(ip in ipaddress.ip_network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")):
        raise argparse.ArgumentTypeError("Expected a private LAN IPv4 address")
    return str(ip)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("address", type=lan_address)
    parser.add_argument("--ca", help="Optional verified PEM CA bundle used by the dedicated gateway")
    args = parser.parse_args()
    context = ssl.create_default_context()
    try:
        if args.ca:
            context.load_verify_locations(cafile=args.ca)
        with socket.create_connection((args.address, 443), timeout=5) as conn:
            with context.wrap_socket(conn, server_hostname=args.address):
                print("PASS: TCP 443 and TLS certificate verification by IP. No HTTP request sent.")
    except ssl.SSLCertVerificationError as err:
        sys.exit(f"STOP: certificate verification failed (code {err.verify_code}). Check the IP SAN, CA and dates.")
    except OSError:
        sys.exit("STOP: check the CA file, route from control, port 443 and TLS support.")


if __name__ == "__main__":
    main()
