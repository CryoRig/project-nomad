FROM alpine:3.20

# dnsmasq: DHCP + TFTP for PXE; busybox udhcpc probes for foreign DHCP servers;
# busybox httpd serves the captive redirect page; curl/bsdtar build the kit.
RUN apk add --no-cache bash jq dnsmasq iproute2 curl libarchive-tools coreutils gzip busybox-extras

COPY provisioner.sh build-kit.sh udhcpc-probe.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/provisioner.sh /usr/local/bin/build-kit.sh /usr/local/bin/udhcpc-probe.sh \
    && mkdir -p /shared

WORKDIR /shared

CMD ["/usr/local/bin/provisioner.sh"]
