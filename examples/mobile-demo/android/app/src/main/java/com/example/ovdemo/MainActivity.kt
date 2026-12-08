package com.example.ovdemo

import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import retrofit2.http.GET

class MainActivity : ComponentActivity()

interface OrderApi {
    @GET("/api/orders")
    suspend fun fetchOrders(): List<String>
}

@Composable
fun OrdersScreen() {
    val count = mutableStateOf(0)
    val endpoint = BuildConfig.API_ENDPOINT
    composable("orders/{id}") {}
    Button(
        modifier = Modifier.testTag("checkout_btn"),
        onClick = { submitOrder() }
    ) {
        Text("Checkout")
    }
}
