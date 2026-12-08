/**
 * The answer every route of the retired built-in cart and checkout gives:
 * /cart, /cart/items, /cart/items/{productId}, /cart/clear and /checkout.
 *
 * They kept a cart in one server process's memory, one per API key unless the
 * client sent X-Cart-Session, so visitors shared a cart and every deploy
 * emptied it. Adding an item read `price` and `stock` from a table that had to
 * be called `products`, and checkout bound its insert values as a single
 * argument, so neither could succeed (production audit 2026-12-05, D9). A cart
 * an app can rely on is a table of its own with rules that give each user
 * their own rows, and an order is created by a function, which may write what
 * the shopper may not (public/docs/agents/functions.md). The routes stay only
 * to say so: 410, nothing changed.
 */

import { createErrorResponse } from './errors'

export const RETIRED_COMMERCE_MESSAGE =
  "Backenly's built-in cart and checkout have been removed. Keep the cart in a table of your own, " +
  'such as cart_items with a user_id column and rules that let each user reach only their own rows, ' +
  'and create the order in a function. Nothing was changed.'

export function retiredCommerceResponse() {
  return createErrorResponse('GONE', RETIRED_COMMERCE_MESSAGE, 410)
}
