// Command history persists chat messages from the Redis stream and serves them over HTTP.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/compose-chat/compose-chat/services/history/internal/api"
	"github.com/compose-chat/compose-chat/services/history/internal/config"
	"github.com/compose-chat/compose-chat/services/history/internal/store"
	"github.com/compose-chat/compose-chat/services/history/internal/stream"
)

func main() {
	cmd := "serve"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	var err error
	switch cmd {
	case "serve":
		err = serve()
	case "healthcheck":
		err = healthcheck()
	default:
		err = fmt.Errorf("unknown command %q (want serve or healthcheck)", cmd)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "history:", err)
		os.Exit(1)
	}
}

// healthcheck exists because the distroless image has no curl or wget.
func healthcheck() error {
	addr := os.Getenv("HTTP_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	client := http.Client{Timeout: 2 * time.Second}
	res, err := client.Get("http://" + addr + "/readyz")
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("readyz returned %d", res.StatusCode)
	}
	return nil
}

func serve() error {
	level := slog.LevelInfo
	if os.Getenv("LOG_LEVEL") == "debug" {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level}))

	cfg, err := config.FromEnv(os.Getenv)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	st, err := store.Connect(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer st.Close()

	ropts, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return fmt.Errorf("parse redis url: %w", err)
	}
	rdb := redis.NewClient(ropts)
	defer rdb.Close()

	consumer := stream.NewConsumer(rdb, st, stream.Options{
		Stream:        cfg.StreamKey,
		DeadLetter:    cfg.DeadLetterKey,
		Group:         cfg.ConsumerGroup,
		Consumer:      cfg.ConsumerName,
		Batch:         cfg.BatchSize,
		ClaimIdle:     cfg.ClaimIdle,
		MaxDeliveries: cfg.MaxDeliveries,
	}, log.With("component", "consumer"))

	srv := &http.Server{
		Addr:              cfg.HTTPAddr,
		Handler:           api.New(st, consumer, cfg.InternalToken, log.With("component", "api")).Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return ctx },
	}

	consumerDone := make(chan error, 1)
	go func() { consumerDone <- consumer.Run(ctx) }()
	serverDone := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", cfg.HTTPAddr)
		serverDone <- srv.ListenAndServe()
	}()

	select {
	case <-ctx.Done():
	case err := <-serverDone:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case err := <-consumerDone:
		if err != nil {
			return fmt.Errorf("consumer: %w", err)
		}
	}
	log.Info("shutting down")
	stop()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}
