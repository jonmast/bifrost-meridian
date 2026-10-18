// Command quota-service is the CLI of Sextant, the Telemetry Hub.
//
//	quota-service serve                                poll Quota and request logs, serve the HTTP API
//	quota-service import-cpa --sqlite <f> --dsn <pg> [--tz <zone>]   seed projection profiles from CPA Manager Plus
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
	_ "time/tzdata"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

const usage = `usage: quota-service <command>

commands:
  serve        poll Quota and request logs, serve the HTTP API
  import-cpa   --sqlite <file> --dsn <postgres> [--tz <zone>]: seed profiles from CPA Manager Plus usage
`

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "serve":
		err = serve()
	case "import-cpa":
		err = quota.ImportCPA(context.Background(), os.Args[2:], os.Stdout)
	case "-h", "--help", "help":
		fmt.Print(usage)
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n%s", os.Args[1], usage)
		os.Exit(2)
	}
	if err != nil {
		slog.Error("fatal", "error", err)
		os.Exit(1)
	}
}

func serve() error {
	cfg, err := quota.ConfigFromEnv()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	svc, err := quota.New(ctx, cfg, quota.Options{})
	if err != nil {
		return err
	}
	defer svc.Close()

	srv := &http.Server{Addr: cfg.ListenAddr, Handler: svc.Handler(), ReadHeaderTimeout: 10 * time.Second}
	polling := make(chan struct{})
	go func() { svc.Run(ctx); close(polling) }()
	defer func() { <-polling }()
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	slog.Info("listening", "addr", cfg.ListenAddr, "poll_interval", cfg.PollInterval.String())
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
