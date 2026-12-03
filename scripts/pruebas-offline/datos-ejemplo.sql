-- Datos con el esquema anterior: dos restaurantes, meseros, mesa, pedido, pago y factura
INSERT INTO "Restaurant" ("id","slug","updatedAt") VALUES (2,'prueba',now());
SELECT setval('"Restaurant_id_seq"', 2);
SET app.restaurant_id = '1';
INSERT INTO "User" ("name","pin","role") VALUES ('Ana','1234','WAITER'),('Encargado','9999','ADMIN');
INSERT INTO "Category" ("name") VALUES ('Platos');
INSERT INTO "Product" ("name","price","categoryId") VALUES ('Baleada', 30, (SELECT id FROM "Category" WHERE "restaurantId"=1));
INSERT INTO "Table" ("number","updatedAt") VALUES (1, now());
INSERT INTO "Order" ("tableId","status","updatedAt") VALUES ((SELECT id FROM "Table" WHERE "restaurantId"=1),'PAID',now());
INSERT INTO "OrderItem" ("orderId","productId","quantity","price") SELECT o.id, p.id, 2, 30 FROM "Order" o, "Product" p WHERE o."restaurantId"=1 AND p."restaurantId"=1;
INSERT INTO "KitchenItem" ("orderId","productId") SELECT o.id, p.id FROM "Order" o, "Product" p WHERE o."restaurantId"=1 AND p."restaurantId"=1;
INSERT INTO "Payment" ("orderId","amount","method") SELECT id, 60, 'CASH' FROM "Order" WHERE "restaurantId"=1;
INSERT INTO "InvoiceRange" ("cai","prefix","rangeFrom","rangeTo","nextNumber","deadline") VALUES ('CAI-TEST','000-001-01',1001,5000,1002, now() + interval '1 year');
INSERT INTO "Invoice" ("number","sequence","rangeId","paymentId","orderId","total","method","lines","issuer")
  SELECT '000-001-01-00001001',1001,r.id,p.id,p."orderId",60,'CASH','[]','{}' FROM "InvoiceRange" r, "Payment" p WHERE r."restaurantId"=1 AND p."restaurantId"=1;
SET app.restaurant_id = '2';
INSERT INTO "User" ("name","pin","role") VALUES ('Luis','1234','WAITER');
