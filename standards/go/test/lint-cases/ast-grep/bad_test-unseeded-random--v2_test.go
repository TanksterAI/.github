package c

import (
	"math/rand/v2"
	"testing"
)

func TestRollsV2(t *testing.T) {
	if rand.IntN(10) > 10 {
		t.Fatal("impossible")
	}
	_ = rand.N(10)
	rand.Shuffle(3, func(i, j int) {})
}
