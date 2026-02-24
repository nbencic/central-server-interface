FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod go.sum* ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o /out/interface ./cmd/interface

FROM alpine:3.20
WORKDIR /app
COPY --from=build /out/interface /usr/local/bin/interface
COPY static /app/static
EXPOSE 32000
ENTRYPOINT ["/usr/local/bin/interface"]
