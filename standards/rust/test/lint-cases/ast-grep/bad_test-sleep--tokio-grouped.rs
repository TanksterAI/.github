use tokio::{sync::Mutex, time::sleep};

#[tokio::test]
async fn waits() {
    sleep(Duration::from_secs(1)).await;
}
