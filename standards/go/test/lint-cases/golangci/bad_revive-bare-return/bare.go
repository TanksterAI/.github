package bare

// Split uses a bare return.
func Split(n int) (a, b int) {
	a = n
	b = n + 1
	return
}
