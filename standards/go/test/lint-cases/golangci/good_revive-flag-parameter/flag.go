package flag

// Mode picks a rendering.
type Mode int

// The rendering modes.
const (
	Plain Mode = iota
	Emphatic
)

// Render takes a mode, not a flag.
func Render(text string, mode Mode) string {
	if mode == Emphatic {
		return text + "!"
	}
	return text
}
