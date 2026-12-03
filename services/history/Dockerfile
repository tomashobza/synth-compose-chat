# syntax=docker/dockerfile:1
FROM golang:1.27-alpine AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
COPY go.mod go.sum ./
# note: the optional extra_ca secret is for networks with TLS inspection; Go also reads certs from SSL_CERT_DIR.
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=secret,id=extra_ca,required=false \
    SSL_CERT_DIR=/etc/ssl/certs:/run/secrets go mod download
COPY . .
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go build -trimpath -ldflags="-s -w" -o /out/history ./cmd/history

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/history /app/history
EXPOSE 8080
ENTRYPOINT ["/app/history"]
CMD ["serve"]
