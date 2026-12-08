import SwiftUI

struct OrdersView: View {
    @State private var itemCount = 0

    func submitOrder() {
        let base = ProcessInfo.processInfo.environment["API_BASE_URL"] ?? ""
        _ = URL(string: "https://example.com/api/orders")
        itemCount += 1
    }

    var body: some View {
        Button("Submit Order", action: { submitOrder() })
            .accessibilityIdentifier("submit_order_btn")
            .accessibilityLabel("Submit Order Action")
    }
}
