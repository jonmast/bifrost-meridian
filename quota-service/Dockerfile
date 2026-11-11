# Quota Service image. Build from quota-service/: docker build quota-service
FROM docker.io/library/golang:1.27.3-alpine3.24@sha256:f2c872bcee949b7be9c490efd02b48a8a2fbf947cdf533f1c58525ec9d8170fd AS builder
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

ENTRYPOINT ["/usr/local/bin/quota-service"]
CMD ["serve"]
