# PROTOTYPE, throwaway (ticket #8)

Builds a dynamically-linked Bifrost and a hello-world Plugin from one Dockerfile at one pin, then checks that the Plugin loads.

    ./run.sh alpine                      # musl
    ./run.sh debian                      # glibc
    ./run.sh alpine STATIC=1             # upstream-style static host: fails
    ./run.sh alpine PLUGIN_TRIMPATH=0    # host/Plugin flag mismatch: fails
    ./run.sh alpine PLUGIN_GOWORK=off    # Plugin as a standalone module
    ./run.sh alpine PLUGIN_DRIFT=1 DRIFT_MOD=github.com/valyala/fasthttp@master PLUGIN_GOWORK=off
    KEEP=1 ./run.sh ...                  # leave the container up on :18090

The UI is stubbed. See FINDINGS.md for the results.
