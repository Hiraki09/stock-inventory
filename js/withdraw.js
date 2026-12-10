/* =====================================================================
   js/withdraw.js — หน้ารายการเบิก
   แอดมินเห็นของทุกคน ผู้ใช้ทั่วไปเห็นเฉพาะของตัวเอง (server เป็นคนกรอง)
   ===================================================================== */
let withdrawals = [];
let returning = null;       // รายการที่กำลังคืน

const el = id => document.getElementById(id);

async function loadWithdrawals() {
    try {
        const response = await fetch('/api/withdrawals', { cache: 'no-store' });
        const result = await response.json();
        if (!result.success) throw new Error(result.message);
        withdrawals = result.data;
        el('scopeNote').textContent = result.all ? 'Showing everyone' : 'Showing only your items';
        renderWithdrawals();
    } catch (error) {
        console.error(error);
        showRow('Failed to load data from Database');
    }
}

function showRow(text) {
    el('withdrawBody').innerHTML = `<tr><td colspan="7" class="empty">${escapeHtml(text)}</td></tr>`;
}

function renderWithdrawals() {
    const query = el('withdrawSearch').value.toLowerCase().trim();
    const rows = withdrawals.filter(row =>
        [row.product_id, row.user, row.note, row.time].some(value => String(value || '').toLowerCase().includes(query)));

    if (rows.length === 0) {
        showRow(withdrawals.length ? 'No items found' : 'No withdrawals yet');
        return;
    }

    el('withdrawBody').innerHTML = rows.map(row => {
        const taken = row.quantity_before - row.quantity_after;
        const left = taken - row.returned;
        return `
            <tr>
                <td class="time">${escapeHtml(row.time).replace(' ', '<br>')}</td>
                <td class="id" translate="no">${escapeHtml(row.product_id)}</td>
                <td class="number"><b>${taken.toLocaleString('en-US')}</b></td>
                <td class="number">${row.quantity_before.toLocaleString('en-US')} → ${row.quantity_after.toLocaleString('en-US')}</td>
                <td translate="no">${escapeHtml(row.user)}</td>
                <td class="note" translate="no">${escapeHtml(row.note || '-')}</td>
                <td class="return">
                    ${row.returned > 0 ? `<div class="returned"><span>Returned</span> ${row.returned.toLocaleString('en-US')}</div>` : ''}
                    ${left > 0 ? `<button type="button" onclick="openReturn(${row.id})">Return</button>` : ''}
                </td>
            </tr>`;
    }).join('');
}

/* ================= คืนของ ================= */
function openReturn(id) {
    returning = withdrawals.find(row => row.id === id);
    const left = returning.quantity_before - returning.quantity_after - returning.returned;
    el('returnId').textContent = returning.product_id;
    el('returnAmount').max = left;
    el('returnAmount').value = left;
    el('returnLimit').textContent = left.toLocaleString('en-US');
    el('returnError').textContent = '';
    el('returnDialog').showModal();
}

async function submitReturn(event) {
    event.preventDefault();
    const button = el('returnSave');
    button.disabled = true;
    el('returnError').textContent = '';

    try {
        const response = await fetch(`/api/withdrawals/${returning.id}/return`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ quantity: Number(el('returnAmount').value) })
        });
        const result = await response.json();
        if (result.success) {
            el('returnDialog').close();
            el('withdrawMessage').textContent = result.message;
        } else {
            el('returnError').textContent = result.message;
        }
        loadWithdrawals();
    } catch (error) {
        console.error(error);
        el('returnError').textContent = 'Cannot connect to server. Check the list before trying again';
    } finally {
        button.disabled = false;
    }
}

loadWithdrawals();
