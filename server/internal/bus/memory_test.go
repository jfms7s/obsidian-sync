package bus_test

import (
	"testing"

	"github.com/jfms7s/obsidian-sync/server/internal/bus"
)

func TestMemory(t *testing.T) {
	runContract(t, func(t *testing.T) bus.Bus { return bus.NewMemory() })
}
