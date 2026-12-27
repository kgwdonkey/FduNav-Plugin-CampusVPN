export function studentTable(text: string, username: string) {
    const table = JSON.parse(text)?.studentTableVms?.[0]
    const expected = username.trim().toLowerCase()
    for (const raw of [table?.studentCode, table?.student?.code]) {
        const code = String(raw ?? '').trim().toLowerCase()
        if (code && code !== expected) throw new Error('教务身份与主程序账号不一致，请断开后使用相同账号认证。')
    }
    return table
}
