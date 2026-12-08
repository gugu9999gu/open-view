import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:http/http.dart' as http;

final router = GoRouter(
  routes: [
    GoRoute(path: '/orders/:id', builder: (_, __) => const OrdersScreen()),
  ],
);

class OrdersScreen extends StatefulWidget {
  const OrdersScreen({super.key});
  @override
  State<OrdersScreen> createState() => _OrdersScreenState();
}

class _OrdersScreenState extends State<OrdersScreen> {
  static const apiBase = String.fromEnvironment('API_BASE_URL');

  Future<void> handleRefresh() async {
    await http.get(Uri.parse('/api/orders'));
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    return ElevatedButton(
      key: const Key('refresh_orders_btn'),
      onPressed: handleRefresh,
      child: const Text('Refresh Orders'),
    );
  }
}
