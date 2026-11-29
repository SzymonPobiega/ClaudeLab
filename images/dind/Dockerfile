# Per-session Docker engine. Runs privileged on the session's private network only.
# Containers it starts (RabbitMQ, databases, Testcontainers...) get internet but no home LAN access.
FROM docker:27-dind
RUN apk add --no-cache iptables ip6tables bash
COPY dind-entrypoint.sh /usr/local/bin/cl-dind-entrypoint
RUN chmod 0755 /usr/local/bin/cl-dind-entrypoint
ENV DOCKER_TLS_CERTDIR=""
EXPOSE 2375
ENTRYPOINT ["/usr/local/bin/cl-dind-entrypoint"]
