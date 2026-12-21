package flag

// Render changes behaviour on a boolean flag.
func Render(text string, upper bool) string {
	if upper {
		return text + "!"
	}
	return text
}
