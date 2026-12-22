#[tokio::test]
#[doc = "start_paused = true"]
async fn reads_the_clock() {
    let now = tokio::time::Instant::now();
    assert!(now.elapsed().is_zero());
}
