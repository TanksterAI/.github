package args

// Numbers is the options object.
type Numbers struct{ A, B, C, D int }

// Sum takes one options object.
func Sum(n Numbers) int {
	return n.A + n.B + n.C + n.D
}
