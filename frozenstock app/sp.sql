DROP PROCEDURE IF EXISTS sp_terima_barang(INT, INT, INT, INT, VARCHAR, DATE, DATE, INT, NUMERIC);
DROP PROCEDURE IF EXISTS sp_jual_fefo(INT, INT, VARCHAR, INT, INT);
DROP PROCEDURE IF EXISTS sp_batalkan_penjualan(INT);

CREATE PROCEDURE sp_terima_barang(
    p_supplier_id     INT,
    p_user_id         INT,
    p_product_id      INT,
    p_warehouse_id    INT,
    p_batch_number    VARCHAR,
    p_production_date DATE,
    p_expiration_date DATE,
    p_quantity        INT,
    p_purchase_price  NUMERIC
)
LANGUAGE plpgsql AS $$
DECLARE
    v_purchase_id INT;
    v_batch_id    INT;
BEGIN
    IF p_quantity <= 0 THEN
        RAISE EXCEPTION 'Jumlah barang harus lebih dari 0';
    END IF;

    INSERT INTO purchase_order (supplier_id, user_id, purchase_date, purchase_status)
    VALUES (p_supplier_id, p_user_id, CURRENT_DATE, 'Received')
    RETURNING purchase_id INTO v_purchase_id;

    INSERT INTO stock_batch (product_id, warehouse_id, batch_number, production_date,
                             expiration_date, initial_quantity, available_quantity)
    VALUES (p_product_id, p_warehouse_id, p_batch_number, p_production_date,
            p_expiration_date, p_quantity, p_quantity)
    RETURNING batch_id INTO v_batch_id;

    INSERT INTO purchase_order_detail (purchase_id, product_id, batch_id, quantity, purchase_price)
    VALUES (v_purchase_id, p_product_id, v_batch_id, p_quantity, p_purchase_price);
END;
$$;

CREATE PROCEDURE sp_jual_fefo(
    p_customer_id    INT,
    p_user_id        INT,
    p_payment_method VARCHAR,
    p_product_id     INT,
    p_quantity       INT
)
LANGUAGE plpgsql AS $$
DECLARE
    v_sales_id INT;
    v_sisa     INT := p_quantity;
    v_ambil    INT;
    v_total    INT;
    r          RECORD;
BEGIN
    IF p_quantity <= 0 THEN
        RAISE EXCEPTION 'Jumlah penjualan harus lebih dari 0';
    END IF;

    SELECT COALESCE(SUM(available_quantity), 0) INTO v_total
    FROM stock_batch
    WHERE product_id = p_product_id AND expiration_date >= CURRENT_DATE;

    IF v_total < p_quantity THEN
        RAISE EXCEPTION 'Stok produk % tidak cukup (tersedia %, diminta %)',
            p_product_id, v_total, p_quantity;
    END IF;

    INSERT INTO sales (customer_id, user_id, payment_method)
    VALUES (p_customer_id, p_user_id, p_payment_method)
    RETURNING sales_id INTO v_sales_id;

    FOR r IN
        SELECT batch_id, available_quantity
        FROM stock_batch
        WHERE product_id = p_product_id
          AND available_quantity > 0
          AND expiration_date >= CURRENT_DATE
        ORDER BY expiration_date ASC, batch_id ASC
    LOOP
        EXIT WHEN v_sisa = 0;
        v_ambil := LEAST(r.available_quantity, v_sisa);

        INSERT INTO sales_detail (sales_id, product_id, batch_id, quantity, selling_price)
        VALUES (v_sales_id, p_product_id, r.batch_id, v_ambil, NULL);

        v_sisa := v_sisa - v_ambil;
    END LOOP;
END;
$$;

CREATE PROCEDURE sp_batalkan_penjualan(p_sales_id INT)
LANGUAGE plpgsql AS $$
DECLARE
    v_status VARCHAR;
BEGIN
    SELECT sales_status INTO v_status FROM sales WHERE sales_id = p_sales_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Penjualan % tidak ditemukan', p_sales_id;
    END IF;

    IF v_status = 'Cancelled' THEN
        RAISE EXCEPTION 'Penjualan % sudah dibatalkan', p_sales_id;
    END IF;

    UPDATE sales SET sales_status = 'Cancelled' WHERE sales_id = p_sales_id;
END;
$$;
