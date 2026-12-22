#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn last_argument() {
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(true);
}

#[::tokio::test(
    start_paused=true,
    flavor = "current_thread"
)]
async fn spread_over_lines() {
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(true);
}

#[test_log::test(tokio::test(start_paused = true))]
async fn wrapped_by_test_log() {
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(true);
}
