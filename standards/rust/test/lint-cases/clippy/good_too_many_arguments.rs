struct Size {
    width: u32,
    height: u32,
    depth: u32,
    scale: u32,
}

fn volume(size: &Size) -> u32 {
    size.width * size.height * size.depth * size.scale
}

fn main() {
    let _ = volume(&Size { width: 1, height: 2, depth: 3, scale: 4 });
}
