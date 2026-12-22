fn volume(width: u32, height: u32, depth: u32, scale: u32) -> u32 {
    width * height * depth * scale
}

fn main() {
    let _ = volume(1, 2, 3, 4);
}
