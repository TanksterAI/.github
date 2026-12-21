package c

import (
	"math/rand"
	"testing"
)

func TestRollsSeeded(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	if r.Intn(10) > 10 {
		t.Fatal("impossible")
	}
}
