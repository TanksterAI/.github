package bare

// Split returns both values explicitly.
func Split(n int) (a, b int) {
	a = n
	b = n + 1
	return a, b
}
