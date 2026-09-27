# Quota Service image. Build from quota-service/: docker build quota-service
FROM docker.io/library/golang:1.27.0-alpine3.24@sha256:4c9fe60190a2a3350ddc51de80d0224b8a6698d12bdfc999fee45ea9d6c46dbc AS builder
WORKDIR /src

ENV CGO_ENABLED=0 GOOS=linux GOFLAGS=-buildvcs=false

COPY go.mod go.sum ./
RUN go mod download

COPY cmd/ ./cmd/
COPY internal/ ./internal/
RUN go build -trimpath -ldflags="-w -s" -o /out/quota-service ./cmd/quota-service

FROM docker.io/library/alpine:3.23.5@sha256:fd791d74b68913cbb027c6546007b3f0d3bc45125f797758156952bc2d6daf40

RUN apk upgrade --no-cache && apk add --no-cache ca-certificates

COPY --from=builder /out/quota-service /usr/local/bin/quota-service

LABEL org.opencontainers.image.source="https://github.com/jonmast/bifrost-meridian"

ENV TZ=America/New_York LISTEN_ADDR=:8080
USER 65534:65534
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1

ENTRYPOINT ["/usr/local/bin/quota-service"]
CMD ["serve"]
