/* =====================================================================
   js/product-detail.js — ป๊อปอัปรูป รายละเอียดสินค้า และเบิกไปใช้
   ใช้ในหน้า Inventory และ Location Finder

   เปิดด้วย openProductDetail({ id, type, footprint, deviceType, cost,
                                durability, quantity, location, date })
   รูปเก็บในฐานข้อมูล (ตาราง product_images) สินค้าละ 1 รูป
   ทุกคนดูรูปได้ แต่ปุ่มเพิ่ม/เปลี่ยน/ลบรูปมีเฉพาะแอดมิน (server ตรวจสิทธิ์ซ้ำ)
   ===================================================================== */
(function () {
    var MAX_SIDE = 1000;        // ย่อรูปก่อนส่ง ให้ด้านยาวไม่เกินนี้ (px)
    var LOW_QUANTITY = 3;
    var current = null;         // สินค้าที่เปิดดูอยู่
    var withdrawing = false;    // กำลังส่งรายการเบิก กันกดซ้ำ
    var dialog, photo, empty, fileInput, pickButton, removeButton, message, amountInput;

    function build() {
        dialog = document.createElement('dialog');
        dialog.className = 'product-dialog';
        dialog.setAttribute('aria-labelledby', 'productDialogId');
        dialog.innerHTML =
            '<div class="product-dialog-body">' +
                '<div class="product-media">' +
                    '<div class="product-photo">' +
                        '<img id="productPhoto" alt="" hidden>' +
                        '<p id="productPhotoEmpty">No photo yet</p>' +
                    '</div>' +
                    '<div class="product-actions" id="productActions">' +
                        '<input type="file" id="productFile" accept="image/*" hidden>' +
                        '<button type="button" id="productPick">Add photo</button>' +
                        '<button type="button" id="productRemove" class="remove" hidden>Remove photo</button>' +
                    '</div>' +
                    '<p class="product-message" id="productMessage" role="status"></p>' +
                    '<div class="resistor-bands" id="productBands"></div>' +
                '</div>' +
                '<div class="product-info">' +
                    '<h3 id="productDialogId" translate="no"></h3>' +
                    '<dl id="productFields"></dl>' +
                    '<form class="withdraw-form" id="withdrawForm">' +
                        '<label for="withdrawAmount">Withdraw for use</label>' +
                        '<div class="withdraw-row">' +
                            '<button type="button" id="withdrawMinus" aria-label="Decrease">−</button>' +
                            '<input type="number" id="withdrawAmount" min="1" step="1" inputmode="numeric" required>' +
                            '<button type="button" id="withdrawPlus" aria-label="Increase">+</button>' +
                            '<output id="withdrawResult"></output>' +
                        '</div>' +
                        '<input type="text" id="withdrawNote" maxlength="200" placeholder="Purpose, e.g. project name (optional)" aria-label="Purpose">' +
                        '<button type="submit" id="withdrawSave">Withdraw</button>' +
                        '<p class="product-message" id="withdrawMessage" role="status"></p>' +
                    '</form>' +
                '</div>' +
                '<button type="button" class="product-close" id="productClose" aria-label="Close">×</button>' +
            '</div>';
        document.body.appendChild(dialog);

        photo = document.getElementById('productPhoto');
        empty = document.getElementById('productPhotoEmpty');
        fileInput = document.getElementById('productFile');
        pickButton = document.getElementById('productPick');
        removeButton = document.getElementById('productRemove');
        message = document.getElementById('productMessage');

        document.getElementById('productClose').onclick = function () { dialog.close(); };
        dialog.onclick = function (event) { if (event.target === dialog) dialog.close(); };
        dialog.onclose = function () { current = null; photo.removeAttribute('src'); };
        pickButton.onclick = function () { fileInput.click(); };
        removeButton.onclick = removePhoto;
        fileInput.onchange = uploadPhoto;

        amountInput = document.getElementById('withdrawAmount');
        amountInput.oninput = updateWithdraw;
        document.getElementById('withdrawMinus').onclick = function () { stepAmount(-1); };
        document.getElementById('withdrawPlus').onclick = function () { stepAmount(1); };
        document.getElementById('withdrawForm').onsubmit = submitWithdraw;
    }

    /* ---------- เบิกไปใช้ ---------- */

    function stepAmount(step) {
        amountInput.value = Math.max(1, (parseInt(amountInput.value, 10) || 0) + step);
        updateWithdraw();
    }

    function updateWithdraw() {
        var stock = parseInt(current.quantity, 10) || 0;
        var amount = Number(amountInput.value);
        var valid = Number.isInteger(amount) && amount >= 1;
        var enough = amount <= stock;
        var result = document.getElementById('withdrawResult');

        result.textContent = stock < 1 ? 'Out of stock'
            : !valid ? ''
            : enough ? stock.toLocaleString('en-US') + ' → ' + (stock - amount).toLocaleString('en-US')
            : 'Not enough stock';
        result.classList.toggle('error', stock < 1 || (valid && !enough));
        document.getElementById('withdrawSave').disabled = withdrawing || !valid || !enough;
    }

    function showWithdrawMessage(text, isError) {
        var target = document.getElementById('withdrawMessage');
        target.textContent = text;
        target.classList.toggle('error', Boolean(isError));
    }

    async function submitWithdraw(event) {
        event.preventDefault();
        if (withdrawing) return;
        var item = current;
        var note = document.getElementById('withdrawNote');

        withdrawing = true;
        updateWithdraw();
        showWithdrawMessage('');
        try {
            var response = await fetch('/api/withdraw', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: item.id, quantity: Number(amountInput.value), note: note.value })
            });
            var result = await response.json();

            /* server ส่งยอดล่าสุดกลับมา ทั้งตอนสำเร็จและตอนของไม่พอ */
            if (Number.isInteger(result.quantity)) {
                item.quantity = result.quantity;
                window.dispatchEvent(new Event('stock-changed'));
            }
            if (current === item) {
                if (result.success) {
                    amountInput.value = 1;
                    note.value = '';
                }
                renderFields(item);
                showWithdrawMessage(result.message, !result.success);
            }
        } catch (error) {
            console.error(error);
            if (current === item) showWithdrawMessage('Cannot connect to server. Check the Withdrawals page before trying again', true);
        } finally {
            withdrawing = false;
            if (current) updateWithdraw();
        }
    }

    function showMessage(text, isError) {
        message.textContent = text;
        message.classList.toggle('error', Boolean(isError));
    }

    function setHasPhoto(hasPhoto) {
        photo.hidden = !hasPhoto;
        empty.hidden = hasPhoto;
        removeButton.hidden = !hasPhoto;
        pickButton.textContent = hasPhoto ? 'Change photo' : 'Add photo';
    }

    function setBusy(busy) {
        pickButton.disabled = busy;
        removeButton.disabled = busy;
    }

    function imageUrl(id) {
        return '/api/product-image?id=' + encodeURIComponent(id);
    }

    function loadPhoto() {
        var id = current.id;
        setHasPhoto(false);
        empty.textContent = 'Loading...';
        photo.alt = id;

        fetch(imageUrl(id)).then(function (response) {
            if (response.status === 404) return null;
            if (!response.ok) throw new Error('HTTP ' + response.status);
            return response.blob();
        }).then(function (blob) {
            if (!current || current.id !== id) return;      // เปิดตัวอื่นไปแล้ว
            empty.textContent = 'No photo yet';
            if (!blob) return;
            showBlob(blob);
        }).catch(function (error) {
            console.error('Photo error:', error);
            if (current && current.id === id) empty.textContent = 'Cannot load photo';
        });
    }

    function showBlob(blob) {
        var url = URL.createObjectURL(blob);
        photo.onload = function () { URL.revokeObjectURL(url); };
        photo.src = url;
        setHasPhoto(true);
    }

    /* ย่อรูปและแปลงเป็น JPEG ในเครื่องผู้ใช้ รูปจากมือถือหลาย MB จะเหลือราว 100-200 KB */
    function shrinkImage(file) {
        return new Promise(function (resolve, reject) {
            var url = URL.createObjectURL(file);
            var image = new Image();
            image.onload = function () {
                URL.revokeObjectURL(url);
                var scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
                var canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
                canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
                var context = canvas.getContext('2d');
                context.fillStyle = '#ffffff';
                context.fillRect(0, 0, canvas.width, canvas.height);
                context.drawImage(image, 0, 0, canvas.width, canvas.height);
                canvas.toBlob(function (blob) {
                    if (blob) resolve(blob); else reject(new Error('Cannot convert image'));
                }, 'image/jpeg', 0.82);
            };
            image.onerror = function () {
                URL.revokeObjectURL(url);
                reject(new Error('Cannot read image'));
            };
            image.src = url;
        });
    }

    async function uploadPhoto() {
        var file = fileInput.files[0];
        fileInput.value = '';
        if (!file || !current) return;
        var id = current.id;
        var blob;

        setBusy(true);
        showMessage('Saving photo...');
        try {
            blob = await shrinkImage(file);
        } catch (error) {
            console.error(error);
            setBusy(false);
            showMessage('Cannot read this file. Use a JPG or PNG photo', true);
            return;
        }
        await send('PUT', id, blob, 'Photo saved', function () { showBlob(blob); });
    }

    async function removePhoto() {
        if (!current || !confirm('Remove the photo of ' + current.id + '?')) return;
        setBusy(true);
        await send('DELETE', current.id, undefined, 'Photo removed', function () { setHasPhoto(false); });
    }

    async function send(method, id, body, successText, onSuccess) {
        try {
            var response = await fetch(imageUrl(id), {
                method: method,
                headers: body ? { 'Content-Type': 'image/jpeg' } : {},
                body: body
            });
            var result = await response.json();
            if (!current || current.id !== id) return;
            if (result.success) onSuccess();
            showMessage(result.success ? successText : result.message, !result.success);
        } catch (error) {
            console.error(error);
            if (current && current.id === id) showMessage('Cannot connect to server', true);
        } finally {
            setBusy(false);
        }
    }

    function renderFields(item) {
        var quantity = parseInt(item.quantity, 10) || 0;

        document.getElementById('productFields').innerHTML = [
            ['QUANTITY', quantity.toLocaleString('en-US'), quantity <= LOW_QUANTITY],
            ['LOCATION', item.location],
            ['TYPE', item.type],
            ['FOOTPRINT', item.footprint],
            ['DEVICE TYPE', item.deviceType],
            ['EQUIPMENT COST', item.cost],
            ['DURABILITY', item.durability],
            ['DATE', item.date]
        ].map(function (field) {
            return '<div><dt>' + field[0] + '</dt><dd translate="no"' + (field[2] ? ' class="low"' : '') + '>' +
                escapeHtml(field[1] || '-') + (field[2] ? ' (LOW)' : '') + '</dd></div>';
        }).join('');
    }

    window.openProductDetail = function (item) {
        if (!dialog) build();
        current = item;

        document.getElementById('productDialogId').textContent = item.id;
        renderFields(item);

        amountInput.value = 1;
        document.getElementById('withdrawNote').value = '';
        showWithdrawMessage('');
        updateWithdraw();

        /* ตัวต้านทาน: แสดงแถบสีใต้รูป (js/resistor-bands.js) */
        document.getElementById('productBands').innerHTML = resistorBandsHtml(item);

        var user = getCurrentUser();
        document.getElementById('productActions').hidden = !(user && user.isAdmin);

        showMessage('');
        setBusy(false);
        if (!dialog.open) dialog.showModal();
        loadPhoto();
    };
})();