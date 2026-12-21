require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const { Pool, types } = require('pg');

types.setTypeParser(1082, (v) => v);

const pool = new Pool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME
});

const app = express();
app.use(express.json());
app.use(express.static('public'));

const sesi = new Map();
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((a) => a[0]));

const pesan = (e) => {
  if (e.code === '23503') return 'Data ini masih dipakai transaksi lain, jadi tidak bisa dihapus.';
  if (e.code === '23505') return 'Data tersebut sudah ada (duplikat).';
  return e.message;
};

const izin = (owner) => (req, res, next) => {
  const u = sesi.get(cookies(req).sid);
  if (!u) return res.status(401).json({ error: 'Silakan login dulu.' });
  if (owner && u.role !== 'Owner') return res.status(403).json({ error: 'Hanya Owner yang boleh melakukan ini.' });
  req.user = u;
  next();
};

const jalan = (fn) => async (req, res) => {
  try {
    res.json((await fn(req, res)) || { ok: true });
  } catch (e) {
    res.status(400).json({ error: pesan(e) });
  }
};

const transaksi = async (fn) => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const hasil = await fn(c);
    await c.query('COMMIT');
    return hasil;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
};

const kosong = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());

app.post('/api/login', jalan(async (req, res) => {
  const { username, password } = req.body;
  const r = await pool.query(
    `SELECT u.user_id AS id, u.full_name AS nama, u.username, r.role_name AS role
     FROM users u JOIN role r ON r.role_id = u.role_id
     WHERE u.username = $1 AND u.password = crypt($2, u.password)`,
    [String(username || '').trim(), String(password || '')]
  );
  if (!r.rows.length) throw new Error('Username atau password salah.');
  const sid = crypto.randomBytes(24).toString('hex');
  sesi.set(sid, r.rows[0]);
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; Path=/; SameSite=Lax`);
  return r.rows[0];
}));

app.post('/api/logout', (req, res) => {
  sesi.delete(cookies(req).sid);
  res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/');
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const u = sesi.get(cookies(req).sid);
  res.json(u || null);
});

app.get('/api/data', izin(false), jalan(async (req) => {
  const q = async (sql) => (await pool.query(sql)).rows;
  const owner = req.user.role === 'Owner';
  const [produk, batch, pelanggan, supplier, gudang, kategori, satuan, penjualan, pembelian, riwayat, pengguna, role] = await Promise.all([
    q(`SELECT p.product_id, p.product_name, p.brand, p.selling_price, p.minimum_stock, p.description,
              c.category_name, u.unit_name, COALESCE(s.total_stok, 0) AS total_stok
       FROM product p JOIN category c ON c.category_id = p.category_id JOIN unit u ON u.unit_id = p.unit_id
       LEFT JOIN v_stok_produk s ON s.product_id = p.product_id ORDER BY p.product_id`),
    q(`SELECT b.batch_id, b.batch_number, b.product_id, p.product_name, w.warehouse_name, b.production_date, b.expiration_date,
              b.initial_quantity, b.available_quantity
       FROM stock_batch b JOIN product p ON p.product_id = b.product_id JOIN warehouse w ON w.warehouse_id = b.warehouse_id
       ORDER BY b.expiration_date, b.batch_id`),
    q('SELECT customer_id, customer_name, phone, email, address FROM customer ORDER BY customer_id'),
    q('SELECT supplier_id, supplier_name, address, phone, email FROM supplier ORDER BY supplier_id'),
    q('SELECT warehouse_id, warehouse_name FROM warehouse ORDER BY warehouse_id'),
    q('SELECT category_id, category_name FROM category ORDER BY category_id'),
    q('SELECT unit_id, unit_name FROM unit ORDER BY unit_id'),
    q(`SELECT s.sales_id, to_char(s.sales_date, 'YYYY-MM-DD HH24:MI') AS tanggal, COALESCE(c.customer_name, 'Umum') AS pelanggan,
              u.full_name AS kasir, s.payment_method, s.total_amount, s.sales_status,
              (SELECT json_agg(json_build_object('produk', p.product_name, 'batch', b.batch_number, 'qty', d.quantity, 'harga', d.selling_price) ORDER BY d.sales_detail_id)
               FROM sales_detail d JOIN product p ON p.product_id = d.product_id JOIN stock_batch b ON b.batch_id = d.batch_id
               WHERE d.sales_id = s.sales_id) AS items
       FROM sales s LEFT JOIN customer c ON c.customer_id = s.customer_id JOIN users u ON u.user_id = s.user_id
       ORDER BY s.sales_id DESC`),
    q(`SELECT o.purchase_id, to_char(o.purchase_date, 'YYYY-MM-DD') AS tanggal, sp.supplier_name, u.full_name AS petugas,
              o.total_amount, o.purchase_status,
              (SELECT json_agg(json_build_object('produk', p.product_name, 'batch', b.batch_number, 'qty', d.quantity, 'harga', d.purchase_price) ORDER BY d.purchase_detail_id)
               FROM purchase_order_detail d JOIN product p ON p.product_id = d.product_id JOIN stock_batch b ON b.batch_id = d.batch_id
               WHERE d.purchase_id = o.purchase_id) AS items
       FROM purchase_order o JOIN supplier sp ON sp.supplier_id = o.supplier_id JOIN users u ON u.user_id = o.user_id
       ORDER BY o.purchase_id DESC`),
    q(`SELECT m.movement_id, to_char(m.movement_date, 'YYYY-MM-DD HH24:MI') AS tanggal, p.product_name, b.batch_number,
              m.movement_type, m.quantity, m.description, u.full_name AS oleh
       FROM stock_movement m JOIN stock_batch b ON b.batch_id = m.batch_id JOIN product p ON p.product_id = b.product_id
       JOIN users u ON u.user_id = m.user_id ORDER BY m.movement_id DESC`),
    owner ? q('SELECT u.user_id, u.username, u.full_name, u.email, u.phone, r.role_name FROM users u JOIN role r ON r.role_id = u.role_id ORDER BY u.user_id') : [],
    q('SELECT role_id, role_name FROM role ORDER BY role_id')
  ]);
  return { produk, batch, pelanggan, supplier, gudang, kategori, satuan, penjualan, pembelian, riwayat, pengguna, role };
}));

app.post('/api/penjualan', izin(false), jalan(async (req) => {
  const { customer_id, payment_method, items } = req.body;
  if (!Array.isArray(items) || !items.length) throw new Error('Keranjang masih kosong.');
  return transaksi(async (c) => {
    const s = await c.query('INSERT INTO sales (customer_id, user_id, payment_method) VALUES ($1, $2, $3) RETURNING sales_id',
      [customer_id ? Number(customer_id) : null, req.user.id, payment_method]);
    const id = s.rows[0].sales_id;
    for (const it of items) {
      let sisa = Number(it.quantity);
      const pid = Number(it.product_id);
      if (!(sisa > 0)) throw new Error('Jumlah harus lebih dari 0.');
      const b = await c.query(
        `SELECT batch_id, available_quantity FROM stock_batch
         WHERE product_id = $1 AND available_quantity > 0 AND expiration_date >= CURRENT_DATE
         ORDER BY expiration_date, batch_id FOR UPDATE`, [pid]);
      const ada = b.rows.reduce((t, x) => t + x.available_quantity, 0);
      if (ada < sisa) {
        const n = await c.query('SELECT product_name FROM product WHERE product_id = $1', [pid]);
        throw new Error(`Stok ${n.rows[0].product_name} tidak cukup (tersedia ${ada}, diminta ${sisa}).`);
      }
      for (const x of b.rows) {
        if (!sisa) break;
        const ambil = Math.min(sisa, x.available_quantity);
        await c.query('INSERT INTO sales_detail (sales_id, product_id, batch_id, quantity, selling_price) VALUES ($1, $2, $3, $4, NULL)',
          [id, pid, x.batch_id, ambil]);
        sisa -= ambil;
      }
    }
    return { ok: true, sales_id: id };
  });
}));

app.post('/api/penjualan/:id/batal', izin(true), jalan(async (req) => {
  const r = await pool.query("UPDATE sales SET sales_status = 'Cancelled' WHERE sales_id = $1 AND sales_status <> 'Cancelled' RETURNING sales_id", [Number(req.params.id)]);
  if (!r.rows.length) throw new Error('Penjualan tidak ditemukan atau sudah dibatalkan.');
}));

app.post('/api/pembelian', izin(true), jalan(async (req) => {
  const { supplier_id, warehouse_id, items } = req.body;
  if (!Array.isArray(items) || !items.length) throw new Error('Data pembelian kosong.');
  return transaksi(async (c) => {
    const o = await c.query("INSERT INTO purchase_order (supplier_id, user_id, purchase_status) VALUES ($1, $2, 'Received') RETURNING purchase_id",
      [Number(supplier_id), req.user.id]);
    for (const it of items) {
      const b = await c.query(
        `INSERT INTO stock_batch (product_id, warehouse_id, batch_number, production_date, expiration_date, initial_quantity, available_quantity)
         VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING batch_id`,
        [Number(it.product_id), Number(warehouse_id), String(it.batch_number).trim(), kosong(it.production_date), it.expiration_date, Number(it.quantity)]);
      await c.query('INSERT INTO purchase_order_detail (purchase_id, product_id, batch_id, quantity, purchase_price) VALUES ($1, $2, $3, $4, $5)',
        [o.rows[0].purchase_id, Number(it.product_id), b.rows[0].batch_id, Number(it.quantity), Number(it.purchase_price)]);
    }
  });
}));

app.post('/api/pelanggan', izin(false), jalan(async (req) => {
  const b = req.body;
  if (!kosong(b.customer_name)) throw new Error('Nama pelanggan wajib diisi.');
  await pool.query('INSERT INTO customer (customer_name, phone, email, address) VALUES ($1, $2, $3, $4)',
    [kosong(b.customer_name), kosong(b.phone), kosong(b.email), kosong(b.address)]);
}));

app.post('/api/supplier', izin(true), jalan(async (req) => {
  const b = req.body;
  if (!kosong(b.supplier_name)) throw new Error('Nama supplier wajib diisi.');
  await pool.query('INSERT INTO supplier (supplier_name, address, phone, email) VALUES ($1, $2, $3, $4)',
    [kosong(b.supplier_name), kosong(b.address), kosong(b.phone), kosong(b.email)]);
}));

app.delete('/api/supplier/:id', izin(true), jalan(async (req) => {
  await pool.query('DELETE FROM supplier WHERE supplier_id = $1', [Number(req.params.id)]);
}));

app.post('/api/produk', izin(true), jalan(async (req) => {
  const b = req.body;
  if (!kosong(b.product_name)) throw new Error('Nama produk wajib diisi.');
  await pool.query(
    `INSERT INTO product (category_id, unit_id, product_name, brand, selling_price, minimum_stock, description)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [Number(b.category_id), Number(b.unit_id), kosong(b.product_name), kosong(b.brand), Number(b.selling_price), Number(b.minimum_stock || 0), kosong(b.description)]);
}));

app.post('/api/pengguna', izin(true), jalan(async (req) => {
  const b = req.body;
  if (!kosong(b.full_name) || !kosong(b.username)) throw new Error('Nama dan username wajib diisi.');
  if (String(b.password || '').length < 6) throw new Error('Password minimal 6 karakter.');
  await pool.query(
    `INSERT INTO users (role_id, username, password, full_name, email, phone)
     VALUES ($1, $2, crypt($3, gen_salt('bf')), $4, $5, $6)`,
    [Number(b.role_id), kosong(b.username), String(b.password), kosong(b.full_name), kosong(b.email), kosong(b.phone)]);
}));

app.delete('/api/pengguna/:id', izin(true), jalan(async (req) => {
  const id = Number(req.params.id);
  if (id === req.user.id) throw new Error('Kamu tidak bisa menghapus akunmu sendiri.');
  await pool.query('DELETE FROM users WHERE user_id = $1', [id]);
}));

app.listen(process.env.PORT, () => {
  console.log('Server jalan di http://localhost:' + process.env.PORT);
});
