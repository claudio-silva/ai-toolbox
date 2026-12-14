BINARY  := imagen
# Baseline major version; overridden by an imagen-vX.Y.Z tag when one exists.
VERSION := $(shell git describe --tags --match 'imagen-v*' --dirty 2>/dev/null | sed 's/^imagen-v//')
ifeq ($(strip $(VERSION)),)
VERSION := 2.0.0
endif
LDFLAGS := -s -w -X main.version=$(VERSION)
# The built binary is committed to the repo, so keep builds reproducible:
# without this Go stamps the current commit hash and dirty flag into it,
# which makes bin/imagen differ on every commit regardless of source changes.
FLAGS   := -trimpath -buildvcs=false -ldflags="$(LDFLAGS)"

# Shipped binaries, one per OS and CPU, named the way aitools (0.3.0+) looks
# them up: bin/<name>-<os>-<arch>. bin/imagen stays an Apple silicon copy for
# older aitools versions, which only know bin/<name>.
PLATFORMS := darwin-arm64 darwin-amd64 linux-amd64 linux-arm64

.PHONY: build dev test vet install clean

build: $(PLATFORMS:%=bin/$(BINARY)-%)
	cp bin/$(BINARY)-darwin-arm64 bin/$(BINARY)

bin/$(BINARY)-%: $(wildcard *.go) go.mod go.sum
	CGO_ENABLED=0 GOOS=$(word 1,$(subst -, ,$*)) GOARCH=$(word 2,$(subst -, ,$*)) \
		go build $(FLAGS) -o $@ .

# Current OS and CPU only, for quick local iteration (not shipped).
dev:
	CGO_ENABLED=0 go build $(FLAGS) -o imagen-dev .

test:
	go test ./...

vet:
	go vet ./...

install: build
	aitools install imagen
	@echo
	@echo "Note: if an imagen MCP server is already running (e.g. spawned by your"
	@echo "MCP client), restart the client so it picks up the newly installed binary."

clean:
	rm -f bin/$(BINARY)-* imagen-dev
