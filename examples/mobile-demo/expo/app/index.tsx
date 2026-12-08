import React, { useState } from 'react';
import { View, Text, Pressable, TextInput } from 'react-native';

export default function HomeScreen() {
  const [count, setCount] = useState(0);
  function handleIncrement() {
    setCount(count + 1);
  }
  return (
    <View testID="home-root">
      <Text testID="home-title">Orders</Text>
      <TextInput testID="order-search" placeholder="Search order" />
      <Pressable testID="increment-btn" accessibilityLabel="Increment Counter" onPress={handleIncrement}>
        <Text>Add Order</Text>
      </Pressable>
    </View>
  );
}
